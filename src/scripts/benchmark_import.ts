import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";

import * as Config from "../Config.ts";
import { DataImporter, DEFAULT_BATCH_SIZE } from "../DataImporter.ts";
import { readGeoJSONFeatures } from "../GeoJSONReader.ts";
import { Repository } from "../Repository.ts";
import getRepository from "../RepositoryFactory.ts";
import { resetDatabase } from "../test/helpers/database.ts";

const FEATURE_COUNT = 2500;
const BENCH_SERIAL_DB = "openskimap_benchmark_serial";
const BENCH_BATCHED_DB = "openskimap_benchmark_batched";

function generateDataset(count: number) {
  const features = [];
  for (let i = 0; i < count; i++) {
    const kind = i % 3;
    const lon = 10.0 + (i % 100) * 0.01;
    const lat = 46.5 + Math.floor(i / 100) * 0.01;

    if (kind === 0) {
      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [lon, lat] },
        properties: {
          type: "skiArea",
          id: `bench-area-${i}`,
          name: `Alpine Resort ${i}`,
          status: "operating",
          activities: ["downhill"],
          sources: [
            { type: "openstreetmap", id: `way/${100000 + i}` },
            { type: "skimap.org", id: 200000 + i },
          ],
          places: [{ localized: { en: { locality: `Town ${i % 50}` } } }],
          statistics: {
            runs: {
              byActivity: {
                downhill: { byDifficulty: { easy: { lengthInKm: 5 } } },
              },
            },
          },
        },
      });
    } else if (kind === 1) {
      features.push({
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: [
            [lon, lat, 1200],
            [lon + 0.005, lat + 0.005, 1800],
          ],
        },
        properties: {
          type: "lift",
          id: `bench-lift-${i}`,
          name: `Chairlift ${i}`,
          liftType: "chair_lift",
          status: "operating",
          sources: [{ type: "openstreetmap", id: `way/${300000 + i}` }],
          places: [{ localized: { en: { locality: `Town ${i % 50}` } } }],
          skiAreas: [],
        },
      });
    } else {
      features.push({
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: [
            [lon, lat, 1800],
            [lon + 0.004, lat + 0.003, 1500],
            [lon + 0.008, lat + 0.006, 1200],
          ],
        },
        properties: {
          type: "run",
          id: `bench-run-${i}`,
          name: `Piste ${i}`,
          uses: ["downhill"],
          difficulty: "intermediate",
          sources: [{ type: "openstreetmap", id: `way/${500000 + i}` }],
          places: [{ localized: { en: { locality: `Town ${i % 50}` } } }],
          skiAreas: [],
        },
      });
    }
  }
  return { type: "FeatureCollection", features };
}

function createInstrumentedPool(database: string) {
  const pool = new Pool({
    host: Config.postgres.host,
    user: Config.postgres.user,
    password: Config.postgres.password,
    database,
    port: Config.postgres.port,
    max: 20,
  });

  let dmlQueries = 0;
  let totalQueries = 0;

  const record = (sql: unknown) => {
    const text = typeof sql === "string" ? sql : (sql as { text?: string })?.text ?? "";
    const trimmed = text.trim().toUpperCase();
    totalQueries++;
    if (
      !trimmed.startsWith("BEGIN") &&
      !trimmed.startsWith("COMMIT") &&
      !trimmed.startsWith("ROLLBACK")
    ) {
      dmlQueries++;
    }
  };

  const origPoolQuery = pool.query.bind(pool);
  pool.query = ((...args: unknown[]) => {
    record(args[0]);
    return (origPoolQuery as (...a: unknown[]) => unknown)(...args);
  }) as Pool["query"];

  const wrappedClients = new WeakSet<object>();
  const origConnect = pool.connect.bind(pool);
  pool.connect = ((...args: unknown[]) => {
    if (typeof args[0] === "function") {
      return (origConnect as (...a: unknown[]) => unknown)(...args);
    }
    return (origConnect as (...a: unknown[]) => Promise<any>)(...args).then((client) => {
      if (!wrappedClients.has(client)) {
        wrappedClients.add(client);
        const origClientQuery = client.query.bind(client);
        client.query = ((...qArgs: unknown[]) => {
          record(qArgs[0]);
          return origClientQuery(...qArgs);
        }) as typeof client.query;
      }
      return client;
    });
  }) as Pool["connect"];

  return {
    pool,
    get dmlQueries() {
      return dmlQueries;
    },
    get totalQueries() {
      return totalQueries;
    },
  };
}

async function run() {
  const tempDir = mkdtempSync(join(tmpdir(), "openskimap-bench-"));
  const filePath = join(tempDir, "dataset.geojson");
  writeFileSync(filePath, JSON.stringify(generateDataset(FEATURE_COUNT)));

  try {
    // 1. Serial per-feature upsert benchmark
    await resetDatabase(BENCH_SERIAL_DB);
    await getRepository(BENCH_SERIAL_DB);
    const serial = createInstrumentedPool(BENCH_SERIAL_DB);
    const serialRepo = new Repository(serial.pool);
    const serialImportID = randomUUID();

    const serialStart = performance.now();
    for await (const feature of readGeoJSONFeatures(filePath)) {
      await serialRepo.upsert(feature, serialImportID);
    }
    const serialElapsedMs = performance.now() - serialStart;
    const serialDml = serial.dmlQueries;
    const serialTotal = serial.totalQueries;
    await serial.pool.end();

    // 2. Batched DataImporter.import benchmark
    await resetDatabase(BENCH_BATCHED_DB);
    await getRepository(BENCH_BATCHED_DB);
    const batched = createInstrumentedPool(BENCH_BATCHED_DB);
    const batchedRepo = new Repository(batched.pool);
    const importer = new DataImporter(batchedRepo, DEFAULT_BATCH_SIZE);
    const batchedImportID = randomUUID();

    const batchedStart = performance.now();
    await importer.import([filePath], batchedImportID);
    const batchedElapsedMs = performance.now() - batchedStart;
    const batchedDml = batched.dmlQueries;
    const batchedTotal = batched.totalQueries;
    await batched.pool.end();

    const maxExpectedDml = 3 * Math.ceil(FEATURE_COUNT / DEFAULT_BATCH_SIZE);
    if (batchedDml > maxExpectedDml) {
      throw new Error(
        `Expected batched DML queries (${batchedDml}) <= ${maxExpectedDml}`
      );
    }

    console.log(
      JSON.stringify(
        {
          features: FEATURE_COUNT,
          batchSize: DEFAULT_BATCH_SIZE,
          maxExpectedDml,
          serial: {
            dmlQueries: serialDml,
            totalQueries: serialTotal,
            elapsedMs: Math.round(serialElapsedMs * 100) / 100,
          },
          batched: {
            dmlQueries: batchedDml,
            totalQueries: batchedTotal,
            elapsedMs: Math.round(batchedElapsedMs * 100) / 100,
          },
          speedup: Math.round((serialElapsedMs / batchedElapsedMs) * 100) / 100,
          dmlQueryReduction: Math.round((serialDml / batchedDml) * 100) / 100,
        },
        null,
        2
      )
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("Benchmark failed", err);
  process.exit(1);
});
