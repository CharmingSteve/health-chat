import { TABLES, tableLocation, type ColumnType } from "./schemas.js";
import { APPLE_SYNC_EVENT_COLUMNS } from "../apple-sync-compact.js";

// Builds the CloudFormation template for the Glue database, the Glue tables, and the Athena workgroup.
// The output is JSON, which CloudFormation accepts as YAML. infra/data.yaml is generated from this file.
const GLUE_TYPE: Record<ColumnType, string> = { VARCHAR: "string", DOUBLE: "double", BOOLEAN: "boolean" };
const PRESTO_VIEW_TYPE: Record<ColumnType, string> = { VARCHAR: "varchar", DOUBLE: "double", BOOLEAN: "boolean" };
export const DATABASE = "health_chat";
export const RESULTS_PREFIX = "athena-results/";

const APPLE_EVENT_COLUMN_LIST = Object.entries(APPLE_SYNC_EVENT_COLUMNS)
  .map(([name]) => `"${name}"`)
  .join(", ");

function resourceName(name: string): string {
  return `Table${name.split("_").map((p) => p[0]!.toUpperCase() + p.slice(1)).join("")}`;
}

function syncView(table: (typeof TABLES)[number]): object {
  const selected: Record<string, string> = table.name === "apple_sync_metrics"
    ? {
      id: "record_id", type: "metric_type", value: "value", unit: "unit",
      start_at: "start_at", end_at: "end_at",
    }
    : {
      id: "record_id", activity_type: "activity_type",
      start_at: "start_at", end_at: "end_at", duration_seconds: "duration_seconds",
      total_energy_kcal: "total_energy_kcal", active_energy_kcal: "active_energy_kcal",
      distance_meters: "distance_meters",
    };
  const common = ["device_id", "export_id", "schema_version", "generated_at", "received_at"]
    .map((column) => `${column} AS ${column}`);
  const tail = ["source_name", "source_bundle_id", "metadata_json"].map((column) => `${column} AS ${column}`);
  const projection = [
    ...common,
    ...Object.entries(selected).map(([output, input]) => `${input} AS ${output}`),
    ...tail,
  ].join(", ");
  const recordKind = table.name === "apple_sync_metrics" ? "metric" : "workout";
  const sql = `
WITH all_events AS (
  SELECT ${APPLE_EVENT_COLUMN_LIST} FROM apple_sync_events_raw
  UNION ALL
  SELECT ${APPLE_EVENT_COLUMN_LIST} FROM apple_sync_events_parquet
),
ranked AS (
  SELECT *, row_number() OVER (
    PARTITION BY device_id, record_kind, record_id
    ORDER BY received_at DESC, export_id DESC,
      CASE WHEN event_kind = 'deletion' THEN 1 ELSE 0 END DESC
  ) AS row_rank
  FROM all_events
  WHERE record_kind = '${recordKind}'
)
SELECT ${projection}
FROM ranked
WHERE row_rank = 1 AND event_kind = '${recordKind}'`.trim();
  const viewDefinition = {
    originalSql: sql,
    catalog: "AwsDataCatalog",
    schema: DATABASE,
    columns: Object.entries(table.columns).map(([name, type]) => ({
      name,
      type: PRESTO_VIEW_TYPE[type],
    })),
  };
  return {
    Name: table.name,
    Description: table.description,
    TableType: "VIRTUAL_VIEW",
    ViewOriginalText: `/* Presto View: ${Buffer.from(JSON.stringify(viewDefinition)).toString("base64")} */`,
    ViewExpandedText: sql,
    Parameters: { presto_view: "true" },
    StorageDescriptor: {
      Columns: Object.entries(table.columns).map(([Name, type]) => ({ Name, Type: GLUE_TYPE[type] })),
      Location: "",
    },
  };
}

export function buildDataTemplate(): object {
  const resources: Record<string, object> = {
    GlueDatabase: {
      Type: "AWS::Glue::Database",
      Properties: {
        CatalogId: { Ref: "AWS::AccountId" },
        DatabaseInput: { Name: DATABASE, Description: "health-chat derived tables (Parquet in the tables bucket)" },
      },
    },
    AthenaWorkGroup: {
      Type: "AWS::Athena::WorkGroup",
      Properties: {
        Name: { "Fn::Sub": "${AWS::StackName}" },
        Description: "Read-only queries from health-chat; results expire after 7 days",
        WorkGroupConfiguration: {
          EnforceWorkGroupConfiguration: true,
          PublishCloudWatchMetricsEnabled: true,
          // 1 GiB per query. The tables are about 40 MiB in total, so normal queries are far below this.
          BytesScannedCutoffPerQuery: 1073741824,
          ResultConfiguration: {
            OutputLocation: { "Fn::Sub": `s3://\${TablesBucket}/${RESULTS_PREFIX}` },
            EncryptionConfiguration: { EncryptionOption: "SSE_S3" },
          },
        },
      },
    },
    TableAppleSyncEventsRaw: {
      Type: "AWS::Glue::Table",
      Properties: {
        CatalogId: { Ref: "AWS::AccountId" },
        DatabaseName: { Ref: "GlueDatabase" },
        TableInput: {
          Name: "apple_sync_events_raw",
          Description: "Private HealthSync JSON Lines intake, including retries and deletion tombstones.",
          TableType: "EXTERNAL_TABLE",
          Parameters: { classification: "json", EXTERNAL: "TRUE" },
          StorageDescriptor: {
            Columns: Object.entries(APPLE_SYNC_EVENT_COLUMNS).map(([Name, type]) => ({ Name, Type: GLUE_TYPE[type] })),
            Location: { "Fn::Sub": "s3://${TablesBucket}/incoming/apple-sync/production/" },
            InputFormat: "org.apache.hadoop.mapred.TextInputFormat",
            OutputFormat: "org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat",
            SerdeInfo: { SerializationLibrary: "org.openx.data.jsonserde.JsonSerDe" },
          },
        },
      },
    },
    TableAppleSyncEventsParquet: {
      Type: "AWS::Glue::Table",
      Properties: {
        CatalogId: { Ref: "AWS::AccountId" },
        DatabaseName: { Ref: "GlueDatabase" },
        TableInput: {
          Name: "apple_sync_events_parquet",
          Description: "Incrementally compacted HealthSync events in Parquet.",
          TableType: "EXTERNAL_TABLE",
          Parameters: { classification: "parquet", EXTERNAL: "TRUE" },
          StorageDescriptor: {
            Columns: Object.entries(APPLE_SYNC_EVENT_COLUMNS).map(([Name, type]) => ({ Name, Type: GLUE_TYPE[type] })),
            Location: { "Fn::Sub": "s3://${TablesBucket}/warehouse/apple_sync_events/" },
            InputFormat: "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat",
            OutputFormat: "org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat",
            SerdeInfo: { SerializationLibrary: "org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe" },
          },
        },
      },
    },
  };
  for (const table of TABLES) {
    resources[resourceName(table.name)] = {
      Type: "AWS::Glue::Table",
      Properties: {
        CatalogId: { Ref: "AWS::AccountId" },
        DatabaseName: { Ref: "GlueDatabase" },
        TableInput: table.kind === "view" ? syncView(table) : {
          Name: table.name,
          Description: table.description,
          TableType: "EXTERNAL_TABLE",
          Parameters: { classification: "parquet", EXTERNAL: "TRUE" },
          StorageDescriptor: {
            Columns: Object.entries(table.columns).map(([Name, type]) => ({ Name, Type: GLUE_TYPE[type] })),
            Location: { "Fn::Sub": `s3://\${TablesBucket}/${tableLocation(table.name)}` },
            InputFormat: "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat",
            OutputFormat: "org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat",
            SerdeInfo: { SerializationLibrary: "org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe" },
          },
        },
      },
    };
  }
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: "health-chat: Glue tables over the Parquet files, and a read-only Athena workgroup. Generated by scripts/gen-data-template.ts.",
    Parameters: {
      TablesBucket: { Type: "String", Description: "Bucket holding warehouse/<table>/data.parquet" },
    },
    Resources: resources,
    Outputs: {
      GlueDatabaseName: { Value: { Ref: "GlueDatabase" } },
      AthenaWorkGroupName: { Value: { Ref: "AthenaWorkGroup" } },
    },
  };
}
