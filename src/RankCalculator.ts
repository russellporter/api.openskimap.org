import type * as GeoJSON from "geojson"

import type { LocationProperties } from "./types.ts"

interface RunStatistics {
  lengthInKm?: number
  count?: number
  maxElevation?: number
  minElevation?: number
  combinedElevationChange?: number
}

interface ActivityStatistics {
  byDifficulty?: {
    [difficulty: string]: RunStatistics
  }
}

export function calculateTotalRunLength(feature: GeoJSON.Feature): number {
  if (!feature.properties?.statistics?.runs?.byActivity) {
    return 0
  }

  const activities = feature.properties.statistics.runs.byActivity as {
    [activity: string]: ActivityStatistics
  }

  let total = 0
  for (const activity of Object.values(activities)) {
    if (!activity.byDifficulty) {
      continue
    }

    for (const difficulty of Object.values(activity.byDifficulty)) {
      total += difficulty.lengthInKm || 0
    }
  }

  return total
}

export function normalizeToRank(lengthInKm: number): number {
  if (lengthInKm <= 0) {
    return 0
  }

  // Log scale: gives ~5 points for 100km, ~3 points for 10km, ~2 points for 3km
  // This keeps rank meaningful but not dominant over name matching
  const rank = Math.log10(lengthInKm + 1) * 2.5
  return Math.min(5, Math.max(0, rank))
}

export function calculateRank(feature: GeoJSON.Feature | { properties: unknown }): number {
  const properties = feature.properties as { type?: string } | null
  const totalLength = calculateTotalRunLength(feature as GeoJSON.Feature)
  return normalizeToRank(totalLength)
}

export function calculateLocationRank(props: LocationProperties): number {
  if (props.type === "peak") {
    const ele = props.elevation ?? 0
    const eleScore = ele > 0 ? Math.min(2.5, (ele / 4000) * 2.5) : 0
    const prom = props.prominence ?? 0
    const promScore = prom > 0 ? Math.min(1.5, Math.log10(prom + 1) * 0.45) : 0
    const wikiScore = props.hasWikidata ? 1.0 : 0
    return Math.min(5, Math.max(0, eleScore + promScore + wikiScore))
  }

  const placeBase = props.type === "city" ? 2.0 : props.type === "town" ? 1.0 : 0.0
  const pop = props.population ?? 0
  const popScore = pop > 0 ? Math.min(2.5, Math.log10(pop + 1) * 0.38) : 0
  const wikiScore = props.hasWikidata ? 0.5 : 0
  return Math.min(5, Math.max(0, placeBase + popScore + wikiScore))
}
