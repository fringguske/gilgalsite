import { randomUUID } from 'node:crypto'
import { and, asc, eq, gte, inArray, lt, lte, max, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  ArgumentError,
  InvalidOperationError,
  KeyNotFoundError,
  UnauthorizedAccessError,
} from '@/ConstructionMS.Application/Common/Exceptions'
import { dec, formatNumber, toNumber } from '@/ConstructionMS.Application/Common/Money'
import {
  VehicleOwnerships,
  type CreateVehicleDto,
  type FuelReceiptListResponseDto,
  type FuelReceiptResponseDto,
  type FuelVehicleSummaryDto,
  type RecordFuelReceiptDto,
  type VehicleOwnership,
  type VehicleResponseDto,
} from '@/ConstructionMS.Application/DTOs/Finance/FuelDtos'
import { mpesaChannelLabels, settleMpesaCharge } from '@/ConstructionMS.Application/Finance/MpesaCharges'
import type { IActorRoleResolver } from '@/ConstructionMS.Application/Services/Auth/IActorRoleResolver'
import type { FuelReceiptFilters, IFuelService } from '@/ConstructionMS.Application/Services/Finance/IFuelService'
import { InputNormalizer } from '../../Common/InputNormalizer'
import { IsolationLevel, type AppDbContext, type DbExecutor } from '../../Data/AppDbContext'
import {
  cashAccounts,
  cashLedgerEntries,
  fuelReceipts,
  projects,
  userProjectAssignments,
  users,
  vehicles,
} from '../../Data/schema'
import { ControlEventWriter } from '../ControlEventWriter'
import { resolveCashAccountForPostingAsync } from './FinanceWorkflowService'

const FuelMethods = new Set(['MPesa', 'Cash', 'Card', 'BankTransfer'])
const recorder = alias(users, 'fuel_recorder')
const monthPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date())

function reference(prefix: string, now: Date): string {
  const iso = now.toISOString()
  return `${prefix}-${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${randomUUID().replace(/-/g, '')}`.slice(0, 30)
}

/** "kdt-302 m" → "KDT 302M": capitals, single spaces. */
function cleanRegistration(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function nextMonth(month: string): string {
  const [year, mon] = month.split('-').map(Number)
  return mon === 12 ? `${year! + 1}-01` : `${year}-${String(mon! + 1).padStart(2, '0')}`
}

/**
 * Fuel bought for vehicles at the pump. The Finance Officer records each station receipt: one vehicle (a company
 * vehicle or another one), one building whose budget pays, and the cash account it came from. It goes out of
 * that account as its own cashbook line, counts as spent on the building, and the CEO is told about it.
 */
export class FuelService implements IFuelService {
  private readonly events: ControlEventWriter

  constructor(private readonly db: AppDbContext, private readonly roles: IActorRoleResolver) {
    this.events = new ControlEventWriter(db)
  }

  async getVehiclesAsync(actorUserId: number, actorRole: string): Promise<VehicleResponseDto[]> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer', 'CEO', 'Auditor')
    const rows = await this.db.select().from(vehicles).orderBy(asc(vehicles.registrationNumber))
    const readings = await this.db
      .select({ vehicleId: fuelReceipts.vehicleId, km: max(fuelReceipts.odometerKm) })
      .from(fuelReceipts)
      .groupBy(fuelReceipts.vehicleId)
    const lastKm = new Map(readings.map(row => [row.vehicleId, row.km === null ? null : Number(row.km)]))
    return rows.map(vehicle => toVehicleDto(vehicle, lastKm.get(vehicle.id) ?? null))
  }

  async createVehicleAsync(request: CreateVehicleDto, actorUserId: number, actorRole: string): Promise<VehicleResponseDto> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer', 'CEO')
    const registration = cleanRegistration(InputNormalizer.requiredText(request.registrationNumber, 'RegistrationNumber', 3, 20))
    if (registration.replace(/ /g, '').length < 3) throw new ArgumentError('Enter the vehicle registration, e.g. KDT 302M.', 'RegistrationNumber')
    const ownership = InputNormalizer.requiredText(request.ownership, 'Ownership', 1, 20)
    if (!(VehicleOwnerships as readonly string[]).includes(ownership)) throw new ArgumentError('Choose Company or Other.', 'Ownership')
    const name = InputNormalizer.optionalText(request.name, 'Name', 100)
    const ownerName = ownership === 'Other' ? InputNormalizer.optionalText(request.ownerName, 'OwnerName', 150) : null

    const [existing] = await this.db.select({ registration: vehicles.registrationNumber }).from(vehicles)
      .where(eq(vehicles.normalizedRegistration, registration.replace(/ /g, ''))).limit(1)
    if (existing) throw new InvalidOperationError(`${existing.registration} is already in the vehicle list.`)
    const [created] = await this.db.insert(vehicles).values({
      registrationNumber: registration,
      name,
      ownership,
      ownerName,
      isActive: true,
      createdByUserId: actorUserId,
      createdAt: new Date(),
    }).returning()
    return toVehicleDto(created!, null)
  }

  async getFuelReceiptsAsync(filters: FuelReceiptFilters, actorUserId: number, actorRole: string): Promise<FuelReceiptListResponseDto> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer', 'CEO', 'Auditor')
    if (!monthPattern.test(filters.month)) throw new ArgumentError('Enter a month in the form YYYY-MM.', 'month')
    const scope = await this.projectScopeAsync(actorUserId, actorRole)
    const from = `${filters.month}-01`
    const to = `${nextMonth(filters.month)}-01`
    const inScope = and(
      scope,
      filters.projectId === null ? undefined : eq(fuelReceipts.projectId, filters.projectId),
      filters.vehicleId === null ? undefined : eq(fuelReceipts.vehicleId, filters.vehicleId),
    )
    const monthRows = await this.loadAsync(and(inScope, gte(fuelReceipts.purchasedOn, from), lt(fuelReceipts.purchasedOn, to)))

    // Consumption and flags look at each vehicle's whole history up to the end of the month, so the first fill of a
    // month is compared with the last one of the month before.
    const vehicleIds = [...new Set(monthRows.map(row => row.vehicleId))]
    const history = vehicleIds.length
      ? await this.loadAsync(and(inArray(fuelReceipts.vehicleId, vehicleIds), lt(fuelReceipts.purchasedOn, to)))
      : []
    const analysed = analyse(history)
    const items = monthRows.map(row => analysed.get(row.id) ?? row)
      .sort((a, b) => b.purchasedOn.localeCompare(a.purchasedOn) || b.recordedAt.getTime() - a.recordedAt.getTime())

    const byVehicle = new Map<number, FuelVehicleSummaryDto>()
    for (const item of items) {
      const summary = byVehicle.get(item.vehicleId) ?? {
        vehicleId: item.vehicleId, registrationNumber: item.vehicleRegistration, name: item.vehicleName,
        ownership: item.vehicleOwnership, fills: 0, litres: 0, amount: 0, kmPerLitre: null, flags: 0,
      }
      summary.fills += 1
      summary.litres = toNumber(dec(summary.litres).plus(item.litres))
      summary.amount = toNumber(dec(summary.amount).plus(item.amount))
      summary.flags += item.flags.length
      byVehicle.set(item.vehicleId, summary)
    }
    for (const summary of byVehicle.values()) {
      const measured = items.filter(item => item.vehicleId === summary.vehicleId && item.kmSincePrevious !== null && item.kmSincePrevious > 0)
      const km = measured.reduce((total, item) => total + item.kmSincePrevious!, 0)
      const litres = measured.reduce((total, item) => total + item.litres, 0)
      summary.kmPerLitre = litres > 0 ? Math.round((km / litres) * 10) / 10 : null
    }
    return {
      month: filters.month,
      items,
      vehicles: [...byVehicle.values()].sort((a, b) => b.amount - a.amount),
      totals: {
        fills: items.length,
        litres: toNumber(items.reduce((total, item) => total.plus(item.litres), dec(0))),
        amount: toNumber(items.reduce((total, item) => total.plus(item.amount), dec(0))),
        transactionCosts: toNumber(items.reduce((total, item) => total.plus(item.transactionCost), dec(0))),
      },
    }
  }

  async recordFuelReceiptAsync(request: RecordFuelReceiptDto, actorUserId: number, actorRole: string): Promise<FuelReceiptResponseDto> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer')
    const vehicleId = InputNormalizer.positiveInt(request.vehicleId, 'VehicleId')
    const projectId = InputNormalizer.positiveInt(request.projectId, 'ProjectId')
    const stationName = InputNormalizer.requiredText(request.stationName, 'StationName', 2, 150).replace(/\s+/g, ' ')
    const receiptNumber = InputNormalizer.requiredText(request.receiptNumber, 'ReceiptNumber', 1, 60).toUpperCase()
    const purchasedOn = request.purchasedOn
    if (purchasedOn > today()) throw new ArgumentError('The receipt date cannot be in the future.', 'PurchasedOn')
    const litres = InputNormalizer.positive(request.litres, 'Litres', 10, 2)
    const pricePerLitre = InputNormalizer.positive(request.pricePerLitre, 'PricePerLitre', 10, 2)
    const amount = InputNormalizer.positive(request.amount, 'Amount', 18, 2)
    // The total on the receipt must agree with litres × price (stations round to the shilling).
    const expected = dec(litres).times(pricePerLitre)
    if (dec(amount).minus(expected).abs().gt(Math.max(5, expected.times(0.01).toNumber()))) {
      throw new ArgumentError(`${formatNumber(litres)} litres at KES ${formatNumber(pricePerLitre)} is KES ${formatNumber(expected)}. Check the litres, price and total on the receipt.`, 'Amount')
    }
    const odometerKm = request.odometerKm ?? null
    const method = InputNormalizer.requiredText(request.method, 'Method', 1, 30)
    if (!FuelMethods.has(method)) throw new ArgumentError('Paid by must be M-Pesa, cash, card or bank transfer.', 'Method')
    // Fuel stations are the tills that may pass the M-Pesa charge to the payer.
    const mpesa = settleMpesaCharge(method, request.mpesaChannel, amount, request.transactionCost, { tillMayCharge: true })
    const externalReference = InputNormalizer.optionalText(request.externalReference, 'ExternalReference', 100)?.toUpperCase() ?? null
    const notes = InputNormalizer.optionalText(request.notes, 'Notes', 500)

    const id = await this.db.transaction(async tx => {
      await this.requireProjectAccessAsync(tx, actorUserId, projectId)
      const [project] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, projectId)).limit(1)
      if (!project) throw new KeyNotFoundError('The building was not found.')
      if (project.status !== 'Active') throw new InvalidOperationError('Fuel can only be charged to an active building.')
      const [vehicle] = await tx.select().from(vehicles).where(eq(vehicles.id, vehicleId)).limit(1)
      if (!vehicle) throw new KeyNotFoundError('The vehicle was not found.')
      if (!vehicle.isActive) throw new InvalidOperationError(`${vehicle.registrationNumber} is no longer in use.`)

      const [duplicate] = await tx.select({ fuelNumber: fuelReceipts.fuelNumber, purchasedOn: fuelReceipts.purchasedOn }).from(fuelReceipts)
        .where(and(
          eq(fuelReceipts.normalizedStation, stationName.toLowerCase().replace(/[^a-z0-9]/g, '')),
          eq(fuelReceipts.normalizedReceipt, receiptNumber.replace(/[^A-Z0-9]/g, ''))))
        .limit(1)
      if (duplicate) throw new InvalidOperationError(`Receipt ${receiptNumber} from ${stationName} is already recorded (${duplicate.fuelNumber}).`)

      const cashAccount = await resolveCashAccountForPostingAsync(tx, projectId, request.cashAccountId ?? null, toNumber(dec(amount).plus(mpesa.charge)))
      const now = new Date()
      const fuelNumber = reference('FUEL', now)
      const [receipt] = await tx.insert(fuelReceipts).values({
        fuelNumber,
        projectId,
        vehicleId,
        stationName,
        receiptNumber,
        purchasedOn,
        litres,
        pricePerLitre,
        amount,
        odometerKm,
        method,
        mpesaChannel: mpesa.channel,
        transactionCost: mpesa.charge,
        externalReference,
        cashAccountId: cashAccount?.id ?? null,
        notes,
        recordedByUserId: actorUserId,
        recordedAt: now,
      }).returning()

      if (cashAccount !== null) {
        const afterFuel = dec(cashAccount.balance).minus(amount)
        const balance = afterFuel.minus(mpesa.charge)
        await tx.update(cashAccounts).set({ balance: toNumber(balance), updatedAt: now }).where(eq(cashAccounts.id, cashAccount.id))
        await tx.insert(cashLedgerEntries).values({
          entryNumber: reference('CASH', now),
          cashAccountId: cashAccount.id,
          projectId,
          amountDelta: toNumber(dec(amount).negated()),
          balanceAfter: toNumber(afterFuel),
          entryType: 'FuelPurchase',
          referenceType: 'FuelReceipt',
          referenceId: receipt!.id,
          referenceNumber: fuelNumber,
          postedByUserId: actorUserId,
          postedAt: now,
          notes: `${formatNumber(litres)} L at ${stationName}`,
        })
        if (mpesa.charge > 0) {
          await tx.insert(cashLedgerEntries).values({
            entryNumber: reference('CASH', now),
            cashAccountId: cashAccount.id,
            projectId,
            amountDelta: toNumber(dec(mpesa.charge).negated()),
            balanceAfter: toNumber(balance),
            entryType: 'TransactionCost',
            referenceType: 'FuelReceipt',
            referenceId: receipt!.id,
            referenceNumber: fuelNumber,
            postedByUserId: actorUserId,
            postedAt: now,
            notes: `M-Pesa ${mpesaChannelLabels[mpesa.channel!]} charge`,
          })
        }
      }

      // The CEO is told about every fuel receipt (WorkflowEventNotifier: FuelReceiptRecorded).
      await this.events.appendAsync({
        chainKey: `FUEL-${receipt!.id}`,
        requisitionId: null,
        projectId,
        entityType: 'FuelReceipt',
        entityId: receipt!.id,
        referenceNumber: fuelNumber,
        eventType: 'FuelReceiptRecorded',
        actorUserId,
        actorRole,
        details: {
          Amount: amount, Litres: litres, PricePerLitre: pricePerLitre, Vehicle: vehicle.registrationNumber,
          StationName: stationName, ReceiptNumber: receiptNumber, OdometerKm: odometerKm, Method: method,
          MpesaChannel: mpesa.channel, TransactionCost: mpesa.charge, CashAccountId: cashAccount?.id ?? null,
        },
        occurredAt: now,
      }, tx)
      return receipt!.id
    }, { isolationLevel: IsolationLevel.ReadCommitted })

    const [loaded] = await this.loadAsync(eq(fuelReceipts.id, id))
    const vehicleHistory = await this.loadAsync(and(eq(fuelReceipts.vehicleId, loaded!.vehicleId), lte(fuelReceipts.purchasedOn, loaded!.purchasedOn)))
    return analyse(vehicleHistory).get(id) ?? loaded!
  }

  private async loadAsync(filter: SQL | undefined): Promise<FuelReceiptResponseDto[]> {
    const rows = await this.db
      .select({
        receipt: fuelReceipts,
        projectName: projects.name,
        vehicleRegistration: vehicles.registrationNumber,
        vehicleName: vehicles.name,
        vehicleOwnership: vehicles.ownership,
        cashAccountName: cashAccounts.name,
        recordedByName: recorder.fullName,
      })
      .from(fuelReceipts)
      .innerJoin(projects, eq(fuelReceipts.projectId, projects.id))
      .innerJoin(vehicles, eq(fuelReceipts.vehicleId, vehicles.id))
      .innerJoin(recorder, eq(fuelReceipts.recordedByUserId, recorder.id))
      .leftJoin(cashAccounts, eq(fuelReceipts.cashAccountId, cashAccounts.id))
      .where(filter)
      .orderBy(asc(fuelReceipts.purchasedOn), asc(fuelReceipts.recordedAt), asc(fuelReceipts.id))
    return rows.map(({ receipt, projectName, vehicleRegistration, vehicleName, vehicleOwnership, cashAccountName, recordedByName }) => ({
      id: receipt.id,
      fuelNumber: receipt.fuelNumber,
      projectId: receipt.projectId,
      projectName,
      vehicleId: receipt.vehicleId,
      vehicleRegistration,
      vehicleName,
      vehicleOwnership: vehicleOwnership as VehicleOwnership,
      stationName: receipt.stationName,
      receiptNumber: receipt.receiptNumber,
      purchasedOn: receipt.purchasedOn,
      litres: receipt.litres,
      pricePerLitre: receipt.pricePerLitre,
      amount: receipt.amount,
      odometerKm: receipt.odometerKm,
      kmSincePrevious: null,
      kmPerLitre: null,
      method: receipt.method,
      mpesaChannel: receipt.mpesaChannel,
      transactionCost: receipt.transactionCost,
      externalReference: receipt.externalReference,
      cashAccountName,
      notes: receipt.notes,
      recordedByName,
      recordedAt: receipt.recordedAt,
      flags: [],
    }))
  }

  private async requireAnyRoleAsync(userId: number, claimedRole: string, ...allowed: string[]): Promise<void> {
    const actor = await this.roles.resolveAsync(userId)
    if (actor === null || actor.effectiveRole !== claimedRole || !allowed.includes(actor.effectiveRole)) {
      throw new UnauthorizedAccessError(`This action requires one of these roles: ${allowed.join(', ')}.`)
    }
  }

  /** The CEO and Auditor see every building; a Finance Officer sees the buildings they are assigned to. */
  private async projectScopeAsync(actorUserId: number, actorRole: string): Promise<SQL | undefined> {
    if (actorRole === 'CEO' || actorRole === 'Auditor') return undefined
    const actor = await this.roles.resolveAsync(actorUserId)
    if (actor?.canSwitchRoles) return undefined
    return sql`EXISTS (SELECT 1 FROM ${userProjectAssignments} WHERE ${userProjectAssignments.userId} = ${actorUserId}
      AND ${userProjectAssignments.projectId} = ${fuelReceipts.projectId} AND ${userProjectAssignments.isActive})`
  }

  private async requireProjectAccessAsync(db: DbExecutor, userId: number, projectId: number): Promise<void> {
    const actor = await this.roles.resolveAsync(userId)
    if (actor?.canSwitchRoles) return
    const [assignment] = await db.select({ id: userProjectAssignments.id }).from(userProjectAssignments)
      .where(and(eq(userProjectAssignments.userId, userId), eq(userProjectAssignments.projectId, projectId), eq(userProjectAssignments.isActive, true)))
      .limit(1)
    if (!assignment) throw new UnauthorizedAccessError('You are not assigned to this building.')
  }
}

function toVehicleDto(vehicle: typeof vehicles.$inferSelect, lastOdometerKm: number | null): VehicleResponseDto {
  return {
    id: vehicle.id,
    registrationNumber: vehicle.registrationNumber,
    name: vehicle.name,
    ownership: vehicle.ownership as VehicleOwnership,
    ownerName: vehicle.ownerName,
    isActive: vehicle.isActive,
    lastOdometerKm,
  }
}

/**
 * For each receipt (given in date order): km since the vehicle's previous reading, km per litre, and flags — the
 * odometer lower than before, two fills the same day, or consumption far from what the vehicle usually does.
 */
function analyse(history: FuelReceiptResponseDto[]): Map<number, FuelReceiptResponseDto> {
  const result = new Map<number, FuelReceiptResponseDto>()
  const byVehicle = new Map<number, FuelReceiptResponseDto[]>()
  for (const row of history) byVehicle.set(row.vehicleId, [...(byVehicle.get(row.vehicleId) ?? []), row])
  for (const rows of byVehicle.values()) {
    let previousReading: number | null = null
    const measured: FuelReceiptResponseDto[] = []
    rows.forEach((row, index) => {
      const item: FuelReceiptResponseDto = { ...row, flags: [] }
      if (index > 0 && rows[index - 1]!.purchasedOn === row.purchasedOn) item.flags.push('Second fill the same day')
      if (row.odometerKm !== null) {
        if (previousReading !== null) {
          if (row.odometerKm < previousReading) {
            item.flags.push('Odometer lower than the previous reading')
          } else {
            item.kmSincePrevious = row.odometerKm - previousReading
            item.kmPerLitre = row.litres > 0 ? Math.round((item.kmSincePrevious / row.litres) * 10) / 10 : null
            if (item.kmPerLitre !== null && item.kmSincePrevious > 0) measured.push(item)
          }
        }
        previousReading = Math.max(previousReading ?? 0, row.odometerKm)
      }
      result.set(row.id, item)
    })
    // Unusual consumption: under half or over twice the vehicle's usual (its median), once there are a few fills.
    if (measured.length >= 3) {
      const sorted = measured.map(item => item.kmPerLitre!).sort((a, b) => a - b)
      const median = sorted[Math.floor(sorted.length / 2)]!
      for (const item of measured) {
        if (item.kmPerLitre! < median / 2 || item.kmPerLitre! > median * 2) {
          result.get(item.id)!.flags.push(`Unusual consumption (${item.kmPerLitre} km/L; usually about ${median})`)
        }
      }
    }
  }
  return result
}
