import { useMemo } from 'react'
import { similarMaterials } from '@/ConstructionMS.Application/Materials/MaterialMatching'
import './similar-materials.css'

interface CatalogueItem { id: number; name: string; unit: string; category?: string | null }

/**
 * While someone types the name of a material to add, the catalogue items that look like it: the same item under
 * another spelling first ("Already in the catalogue"), then close names. Choosing one uses that item instead of
 * adding a second copy.
 */
export function SimilarMaterials<T extends CatalogueItem>({ name, unit, materials, onUse, useLabel = 'Use this' }: {
  name: string
  unit: string
  materials: readonly T[]
  onUse: (material: T) => void
  useLabel?: string
}) {
  const matches = useMemo(() => similarMaterials(name, unit, materials), [name, unit, materials])
  if (matches.length === 0) return null
  const same = matches.find(match => match.sameItem)
  return (
    <div className={`similar-materials${same ? ' same' : ''}`} role="status" aria-live="polite">
      <p>{same
        ? <><strong>Already in the catalogue.</strong> Use it instead of adding it again.</>
        : <><strong>Is it one of these?</strong> These are already in the catalogue.</>}</p>
      <ul>
        {matches.map(({ material, sameItem, otherUnit }) => (
          <li key={material.id}>
            <span>
              {material.name} <small>· {material.unit}{otherUnit ? ' (different unit)' : ''}{material.category ? ` · ${material.category}` : ''}</small>
              {sameItem && <em>Same item</em>}
            </span>
            <button type="button" onClick={() => onUse(material)}>{useLabel}</button>
          </li>
        ))}
      </ul>
    </div>
  )
}
