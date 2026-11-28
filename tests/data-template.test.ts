import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildDataTemplate } from "../src/ingest/data-template.js";
import { TABLES } from "../src/ingest/schemas.js";

describe("infra/data.yaml", () => {
  it("is exactly what the generator produces from the table schemas (regenerate with scripts/gen-data-template.ts)", () => {
    const committed = readFileSync(resolve(import.meta.dirname, "..", "infra", "data.yaml"), "utf8");
    const body = committed.split("\n").slice(2).join("\n");
    expect(JSON.parse(body)).toEqual(JSON.parse(JSON.stringify(buildDataTemplate())));
  });

  it("defines external tables and current-state Apple Sync views", () => {
    const resources = (buildDataTemplate() as { Resources: Record<string, { Type: string; Properties: { TableInput?: { Name: string; TableType: string; StorageDescriptor: { Location: { "Fn::Sub"?: string } } } } }> }).Resources;
    const glue = Object.values(resources).filter((r) => r.Type === "AWS::Glue::Table");
    expect(glue).toHaveLength(TABLES.length + 2);
    for (const table of TABLES) {
      const match = glue.find((g) => g.Properties.TableInput?.Name === table.name);
      expect(match).toBeDefined();
      if (table.kind === "view") {
        expect(match?.Properties.TableInput?.TableType).toBe("VIRTUAL_VIEW");
      } else {
        expect(match?.Properties.TableInput?.StorageDescriptor.Location["Fn::Sub"]).toBe(`s3://\${TablesBucket}/warehouse/${table.name}/`);
      }
    }
    expect(glue.map((g) => g.Properties.TableInput?.Name)).toEqual(expect.arrayContaining([
      "apple_sync_events_raw",
      "apple_sync_events_parquet",
    ]));
  });

  it("uses only the Glue types that Parquet columns map to", () => {
    for (const table of TABLES) {
      for (const type of Object.values(table.columns)) expect(["VARCHAR", "DOUBLE", "BOOLEAN"]).toContain(type);
    }
  });

  it("uses Athena-compatible types in virtual view metadata", () => {
    const resources = (buildDataTemplate() as {
      Resources: Record<string, { Type: string; Properties: { TableInput?: { Name: string; ViewOriginalText?: string } } }>;
    }).Resources;
    const metadata = Object.values(resources)
      .map((resource) => resource.Properties.TableInput)
      .filter((table) => table?.ViewOriginalText);
    expect(metadata).toHaveLength(2);
    for (const table of metadata) {
      const encoded = table?.ViewOriginalText?.match(/Presto View: ([A-Za-z0-9+/=]+) /)?.[1];
      expect(encoded).toBeDefined();
      const view = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8")) as {
        columns: { type: string }[];
      };
      expect(view.columns.every((column) => ["varchar", "double", "boolean"].includes(column.type))).toBe(true);
    }
  });
});
