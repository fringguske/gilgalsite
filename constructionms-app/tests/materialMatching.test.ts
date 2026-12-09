import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isSameMaterial,
  materialNameKey,
  materialUnitKey,
  nameSimilarity,
  similarMaterials,
} from '../src/ConstructionMS.Application/Materials/MaterialMatching'

test('names that only differ in spacing, case, punctuation, order, plurals or unit spelling are the same item', () => {
  const cement = materialNameKey('Cement 50kg')
  for (const variant of ['cement 50 kg', 'CEMENT 50KG', '50 kg Cement', 'Cement (50kgs)', 'Cement - 50 Kilograms', 'cement, 50 kg']) {
    assert.equal(materialNameKey(variant), cement, variant)
  }
  assert.equal(materialNameKey('3" General Purpose Nails'), materialNameKey('General purpose nail 3 inch'))
  assert.equal(materialNameKey('Y12 bars'), materialNameKey('Y12 Bar'))
  assert.equal(materialNameKey('Binding wire'), materialNameKey('binding  wire'))
  assert.equal(materialNameKey('Bag of cement'), materialNameKey('Cement bag'))
  assert.equal(materialNameKey('Iron sheets 1.5mm'), materialNameKey('Iron sheet 1.5 mm'))
})

test('different sizes and different items stay different', () => {
  assert.notEqual(materialNameKey('Y12 bars'), materialNameKey('Y10 bars'))
  assert.notEqual(materialNameKey('Cement 50kg'), materialNameKey('Cement 25kg'))
  assert.notEqual(materialNameKey('Iron sheets 1.5mm'), materialNameKey('Iron sheets 2mm'))
  assert.notEqual(materialNameKey('Ballast'), materialNameKey('Sand'))
})

test('units written differently are one unit', () => {
  assert.equal(materialUnitKey('Bags'), materialUnitKey('bag'))
  assert.equal(materialUnitKey('sack'), materialUnitKey('bag'))
  assert.equal(materialUnitKey('Pieces'), materialUnitKey('pcs'))
  assert.equal(materialUnitKey('tonnes'), materialUnitKey('Ton'))
  assert.equal(materialUnitKey('Litres'), materialUnitKey('ltr'))
  assert.notEqual(materialUnitKey('bags'), materialUnitKey('tonnes'))
  assert.ok(isSameMaterial({ name: 'cement 50 kg', unit: 'Bags' }, { name: 'Cement 50kg', unit: 'bag' }))
  assert.ok(!isSameMaterial({ name: 'Cement 50kg', unit: 'tonnes' }, { name: 'Cement 50kg', unit: 'bags' }))
})

test('close names are suggested, the same item first, unrelated ones not at all', () => {
  const catalogue = [
    { id: 1, name: 'Cement 50kg', unit: 'bags' },
    { id: 2, name: 'Binding Wire', unit: 'rolls' },
    { id: 3, name: 'Y12 bars', unit: 'pieces' },
    { id: 4, name: 'Ballast', unit: 'tonnes' },
    { id: 5, name: 'Cement 25kg', unit: 'bags' },
  ]
  const same = similarMaterials('cement 50 kg', 'Bag', catalogue)
  assert.equal(same[0]?.material.id, 1)
  assert.equal(same[0]?.sameItem, true)
  assert.ok(same.some(match => match.material.id === 5 && !match.sameItem), 'the 25 kg bag is suggested as similar')
  assert.ok(!same.some(match => match.material.id === 4), 'ballast is not suggested for cement')

  const typo = similarMaterials('Cemment 50kg', 'bags', catalogue)
  assert.equal(typo[0]?.material.id, 1, 'a spelling slip still finds cement')
  assert.equal(typo[0]?.sameItem, false)

  const longer = similarMaterials('Binding wire 1mm', 'rolls', catalogue)
  assert.equal(longer[0]?.material.id, 2)

  const otherUnit = similarMaterials('Cement 50kg', 'tonnes', catalogue)
  assert.equal(otherUnit[0]?.material.id, 1)
  assert.equal(otherUnit[0]?.sameItem, false)
  assert.equal(otherUnit[0]?.otherUnit, true)

  assert.deepEqual(similarMaterials('Paint', 'tins', catalogue), [])
  assert.deepEqual(similarMaterials('c', '', catalogue), [])
  assert.ok(nameSimilarity('Y12 bars', 'Y10 bars') < 1)
})
