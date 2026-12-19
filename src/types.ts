import type * as GeoJSON from "geojson";
import type {
  LiftFeature,
  RunFeature,
  SkiAreaFeature,
  SpotFeature,
} from "openskidata-format";

export type Feature =
  | RunFeature
  | LiftFeature
  | SkiAreaFeature
  | SpotFeature;

export type LocationType = "peak" | "city" | "town" | "village";

export interface LocationProperties {
  id: string;
  type: LocationType;
  name: string;
  altNames?: string[];
  elevation?: number;
  prominence?: number;
  population?: number;
  hasWikidata?: boolean;
  country?: string;
  countryCode?: string;
  region?: string;
  regionCode?: string;
}

export type LocationFeature = GeoJSON.Feature<GeoJSON.Point, LocationProperties>;

export type SearchResultFeature = Feature | LocationFeature;

export type SearchFeatureType = "skiArea" | "lift" | "run";
export type SearchType = SearchFeatureType | LocationType;
