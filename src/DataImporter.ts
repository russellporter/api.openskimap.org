import { readGeoJSONFeatures } from "./GeoJSONReader.ts";
import type { Repository } from "./Repository.ts";
import type { Feature } from "./types.ts";

export const DEFAULT_BATCH_SIZE = 500;

export class DataImporter {
  private repository: Repository;
  private batchSize: number;

  constructor(repository: Repository, batchSize: number = DEFAULT_BATCH_SIZE) {
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new RangeError(
        `batchSize must be a positive integer, got ${batchSize}`
      );
    }
    this.repository = repository;
    this.batchSize = batchSize;
  }

  import = async (geoJSONFiles: string[], importID: string): Promise<void> => {
    let batch: Feature[] = [];

    const flush = async () => {
      if (batch.length === 0) {
        return;
      }
      await this.repository.upsertBatch(batch, importID);
      batch = [];
    };

    for (const file of geoJSONFiles) {
      for await (const feature of readGeoJSONFeatures(file)) {
        batch.push(feature);
        if (batch.length >= this.batchSize) {
          await flush();
        }
      }
    }

    await flush();
  };

  purgeOldData = async (excludingImportID: string): Promise<void> => {
    return await this.repository.removeExceptImport(excludingImportID);
  };
}
