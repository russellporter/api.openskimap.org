import { createReadStream } from "node:fs";
import * as readline from "node:readline";

import type { Repository } from "./Repository.ts";
import type { LocationFeature } from "./types.ts";

const BATCH_SIZE = 5000;

export class LocationImporter {
  private repository: Repository;

  constructor(repository: Repository) {
    this.repository = repository;
  }

  import = async (geoJSONLFiles: string[], importID: string): Promise<number> => {
    let total = 0;
    let batch: LocationFeature[] = [];

    const flush = async () => {
      if (batch.length === 0) {
        return;
      }
      await this.repository.upsertLocationsBatch(batch, importID);
      total += batch.length;
      batch = [];
    };

    for (const file of geoJSONLFiles) {
      const rl = readline.createInterface({
        input: createReadStream(file, { encoding: "utf8" }),
        crlfDelay: Infinity,
      });

      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        batch.push(JSON.parse(trimmed) as LocationFeature);
        if (batch.length >= BATCH_SIZE) {
          await flush();
        }
      }
    }

    await flush();
    return total;
  };

  purgeOldData = async (excludingImportID: string): Promise<void> => {
    await this.repository.removeLocationsExceptImport(excludingImportID);
  };
}
