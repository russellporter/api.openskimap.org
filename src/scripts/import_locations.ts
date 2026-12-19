import { randomUUID } from "node:crypto";

import { LocationImporter } from "../LocationImporter.ts";
import getRepository from "../RepositoryFactory.ts";

(async () => {
  try {
    const args = process.argv.slice(2);
    const files = args.filter((arg) => !arg.startsWith("--"));

    if (files.length === 0) {
      console.error("No files to import. Provide GeoJSONL files as arguments.");
      process.exit(1);
    }

    const repository = await getRepository();
    const importer = new LocationImporter(repository);
    const importID = randomUUID();

    const startedAt = Date.now();
    const count = await importer.import(files, importID);
    await importer.purgeOldData(importID);
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`Imported ${count} locations in ${elapsedSec}s`);
  } catch (e) {
    console.error("Failed importing locations", e);
    process.exit(1);
  }
})();
