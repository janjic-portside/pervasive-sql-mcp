#!/usr/bin/env node
/**
 * Pervasive SQL MCP Server
 * 
 * A Model Context Protocol server that provides tools for interacting with
 * Pervasive SQL databases via ODBC. Supports querying, schema inspection,
 * stored procedures, and database metadata operations.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod';
import odbc, { Connection, Result } from 'odbc';

// ============================================================================
// Connection Helpers
// ============================================================================

/**
 * Build an ODBC connection string from DSN + optional credentials
 */
function buildConnectionString(
  dsn?: string,
  username?: string,
  password?: string
): string {
  const effectiveDsn = dsn ?? process.env.PERVASIVE_DSN;
  if (!effectiveDsn) {
    throw new Error(
      'No DSN provided. Pass `dsn` to the tool call or set PERVASIVE_DSN in the environment.'
    );
  }
  
  const parts: string[] = [`DSN=${effectiveDsn}`];
  if (username) parts.push(`UID=${username}`);
  if (password) parts.push(`PWD=${password}`);
  return parts.join(';');
}

/**
 * Open an ODBC connection. Caller is responsible for closing it.
 */
async function openConnection(params: {
  dsn?: string;
  username?: string;
  password?: string;
}): Promise<Connection> {
  const connStr = buildConnectionString(params.dsn, params.username, params.password);
  return odbc.connect(connStr);
}

/**
 * Normalize node-odbc results to an array of rows.
 * Handles both array results and objects with `.rows` property.
 */
function normalizeRows<T = Record<string, unknown>>(result: Result<T> | T[]): T[] {
  if (Array.isArray(result)) return result;
  return [];
}

/**
 * Format error for MCP response
 */
function formatError(error: unknown): string {
  if (error instanceof Error) {
    return `Error: ${error.message}`;
  }
  return `Error: ${String(error)}`;
}

// ============================================================================
// Common Zod Schemas for Tool Parameters
// ============================================================================

const connectionSchema = {
  dsn: z.string().optional().describe('ODBC DSN name for the Pervasive database. Falls back to PERVASIVE_DSN env var if not provided.'),
  username: z.string().optional().describe('Optional username for database authentication.'),
  password: z.string().optional().describe('Optional password for database authentication.'),
};

// ============================================================================
// MCP Server Setup
// ============================================================================

const server = new McpServer({
  name: 'pervasive-sql-mcp',
  version: '1.0.0',
});

// ============================================================================
// Tool: test_connection
// ============================================================================

server.registerTool(
  'test_connection',
  {
    title: 'Test Connection',
    description: 'Verify connectivity to the Pervasive SQL database and return connection info.',
    inputSchema: connectionSchema,
  },
  async ({ dsn, username, password }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        // Simple probe query
        const result = await conn.query<{ test_value: number }>('SELECT 1 AS test_value');
        const rows = normalizeRows(result);
        
        const payload = {
          ok: true,
          dsn: dsn ?? process.env.PERVASIVE_DSN ?? null,
          testQuery: 'SELECT 1 AS test_value',
          result: rows,
          message: 'Connection successful!',
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: query
// ============================================================================

server.registerTool(
  'query',
  {
    title: 'Execute SQL Query',
    description: 'Execute arbitrary SQL against the Pervasive database. Supports SELECT, INSERT, UPDATE, DELETE, and any other Pervasive SQL syntax.',
    inputSchema: {
      ...connectionSchema,
      sql: z.string().min(1).describe('SQL statement to execute. Use Pervasive SQL syntax.'),
      maxRows: z.number().int().positive().optional().describe('Optional limit on number of rows returned (for SELECT queries).'),
    },
  },
  async ({ dsn, username, password, sql, maxRows }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const result = await conn.query(sql);
        let rows = normalizeRows(result);
        
        // Apply row limit if specified
        if (typeof maxRows === 'number' && rows.length > maxRows) {
          rows = rows.slice(0, maxRows);
        }
        
        // Get affected rows count for non-SELECT statements
        const rowsAffected = (result as any).count ?? (result as any).rowCount ?? null;
        
        const payload = {
          sql,
          rowCount: rows.length,
          rowsAffected,
          rows,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: list_tables
// ============================================================================

server.registerTool(
  'list_tables',
  {
    title: 'List Tables',
    description: 'List tables and views in the database using ODBC metadata. Returns table names, types, and schemas.',
    inputSchema: {
      ...connectionSchema,
      catalog: z.string().nullable().optional().describe('Catalog name filter (often unused in Pervasive; leave null).'),
      schema: z.string().nullable().optional().describe('Schema name filter. Leave null for all schemas.'),
      tablePattern: z.string().nullable().optional().describe("Table name pattern. Use '%' for all tables, or 'CUST%' to filter."),
      tableType: z.string().nullable().optional().describe("Table type filter: 'TABLE', 'VIEW', or 'TABLE,VIEW'. Defaults to 'TABLE'."),
    },
  },
  async ({ dsn, username, password, catalog, schema, tablePattern, tableType }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const result = await (conn as any).tables(
          catalog ?? null,
          schema ?? null,
          tablePattern ?? '%',
          tableType ?? 'TABLE'
        );
        const rows = normalizeRows<any>(result);
        
        const tables = rows.map((r) => ({
          catalog: r.TABLE_CAT ?? r.table_cat ?? null,
          schema: r.TABLE_SCHEM ?? r.table_schem ?? null,
          name: r.TABLE_NAME ?? r.table_name ?? null,
          type: r.TABLE_TYPE ?? r.table_type ?? null,
          remarks: r.REMARKS ?? r.remarks ?? null,
        }));
        
        const payload = {
          filters: { catalog, schema, tablePattern, tableType: tableType ?? 'TABLE' },
          count: tables.length,
          tables,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: describe_table
// ============================================================================

server.registerTool(
  'describe_table',
  {
    title: 'Describe Table',
    description: 'Get detailed column information for a specific table using ODBC metadata.',
    inputSchema: {
      ...connectionSchema,
      table: z.string().min(1).describe('Table name to describe.'),
      schema: z.string().nullable().optional().describe('Optional schema name for the table.'),
    },
  },
  async ({ dsn, username, password, table, schema }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const result = await (conn as any).columns(null, schema ?? null, table, '%');
        const rows = normalizeRows<any>(result);
        
        const columns = rows.map((r) => ({
          table: r.TABLE_NAME ?? r.table_name ?? table,
          column: r.COLUMN_NAME ?? r.column_name,
          type: r.TYPE_NAME ?? r.type_name,
          dataType: r.DATA_TYPE ?? r.data_type ?? null,
          size: r.COLUMN_SIZE ?? r.column_size ?? null,
          decimalDigits: r.DECIMAL_DIGITS ?? r.decimal_digits ?? null,
          nullable: r.NULLABLE === 1 || r.IS_NULLABLE === 'YES' || r.is_nullable === 'YES',
          defaultValue: r.COLUMN_DEF ?? r.column_def ?? null,
          ordinalPosition: r.ORDINAL_POSITION ?? r.ordinal_position ?? null,
          remarks: r.REMARKS ?? r.remarks ?? null,
        }));
        
        // Sort by ordinal position if available
        columns.sort((a, b) => (a.ordinalPosition ?? 0) - (b.ordinalPosition ?? 0));
        
        const payload = {
          table,
          schema: schema ?? null,
          columnCount: columns.length,
          columns,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_primary_keys
// ============================================================================

server.registerTool(
  'get_primary_keys',
  {
    title: 'Get Primary Keys',
    description: 'Retrieve primary key information for a table using ODBC metadata.',
    inputSchema: {
      ...connectionSchema,
      table: z.string().min(1).describe('Table name to get primary keys for.'),
      schema: z.string().nullable().optional().describe('Optional schema name.'),
    },
  },
  async ({ dsn, username, password, table, schema }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const result = await (conn as any).primaryKeys(null, schema ?? null, table);
        const rows = normalizeRows<any>(result);
        
        const primaryKeys = rows.map((r) => ({
          table: r.TABLE_NAME ?? r.table_name ?? table,
          column: r.COLUMN_NAME ?? r.column_name,
          keySequence: r.KEY_SEQ ?? r.key_seq ?? null,
          pkName: r.PK_NAME ?? r.pk_name ?? null,
        }));
        
        const payload = {
          table,
          schema: schema ?? null,
          primaryKeys,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_foreign_keys
// ============================================================================

server.registerTool(
  'get_foreign_keys',
  {
    title: 'Get Foreign Keys',
    description: 'Retrieve foreign key relationships for a table.',
    inputSchema: {
      ...connectionSchema,
      table: z.string().min(1).describe('Table name to get foreign keys for.'),
      schema: z.string().nullable().optional().describe('Optional schema name.'),
    },
  },
  async ({ dsn, username, password, table, schema }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const result = await (conn as any).foreignKeys(null, schema ?? null, table, null, null, null);
        const rows = normalizeRows<any>(result);
        
        const foreignKeys = rows.map((r) => ({
          pkTable: r.PKTABLE_NAME ?? r.pktable_name ?? null,
          pkColumn: r.PKCOLUMN_NAME ?? r.pkcolumn_name ?? null,
          fkTable: r.FKTABLE_NAME ?? r.fktable_name ?? null,
          fkColumn: r.FKCOLUMN_NAME ?? r.fkcolumn_name ?? null,
          keySequence: r.KEY_SEQ ?? r.key_seq ?? null,
          fkName: r.FK_NAME ?? r.fk_name ?? null,
          pkName: r.PK_NAME ?? r.pk_name ?? null,
        }));
        
        const payload = {
          table,
          schema: schema ?? null,
          foreignKeys,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_indexes
// ============================================================================

server.registerTool(
  'get_indexes',
  {
    title: 'Get Indexes',
    description: 'Retrieve index information for a table.',
    inputSchema: {
      ...connectionSchema,
      table: z.string().min(1).describe('Table name to get indexes for.'),
      schema: z.string().nullable().optional().describe('Optional schema name.'),
      unique: z.boolean().optional().describe('If true, only return unique indexes. Default: false (all indexes).'),
    },
  },
  async ({ dsn, username, password, table, schema, unique }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        // SQL_INDEX_ALL = 1, SQL_INDEX_UNIQUE = 0
        const indexType = unique ? 0 : 1;
        const result = await (conn as any).indexes(null, schema ?? null, table, indexType, 0);
        const rows = normalizeRows<any>(result);
        
        const indexes = rows.map((r) => ({
          table: r.TABLE_NAME ?? r.table_name ?? table,
          indexName: r.INDEX_NAME ?? r.index_name ?? null,
          column: r.COLUMN_NAME ?? r.column_name ?? null,
          nonUnique: r.NON_UNIQUE ?? r.non_unique ?? null,
          type: r.TYPE ?? r.type ?? null,
          ordinalPosition: r.ORDINAL_POSITION ?? r.ordinal_position ?? null,
          sortOrder: r.ASC_OR_DESC ?? r.asc_or_desc ?? null,
          cardinality: r.CARDINALITY ?? r.cardinality ?? null,
        }));
        
        const payload = {
          table,
          schema: schema ?? null,
          uniqueOnly: unique ?? false,
          indexes,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_stored_procedures
// ============================================================================

server.registerTool(
  'get_stored_procedures',
  {
    title: 'Get Stored Procedures',
    description: 'List stored procedures in the database.',
    inputSchema: {
      ...connectionSchema,
      schema: z.string().nullable().optional().describe('Optional schema name filter.'),
      procedurePattern: z.string().nullable().optional().describe("Procedure name pattern. Use '%' for all procedures."),
    },
  },
  async ({ dsn, username, password, schema, procedurePattern }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const result = await (conn as any).procedures(null, schema ?? null, procedurePattern ?? '%');
        const rows = normalizeRows<any>(result);
        
        const procedures = rows.map((r) => ({
          catalog: r.PROCEDURE_CAT ?? r.procedure_cat ?? null,
          schema: r.PROCEDURE_SCHEM ?? r.procedure_schem ?? null,
          name: r.PROCEDURE_NAME ?? r.procedure_name ?? null,
          type: r.PROCEDURE_TYPE ?? r.procedure_type ?? null,
          remarks: r.REMARKS ?? r.remarks ?? null,
        }));
        
        const payload = {
          filters: { schema, procedurePattern },
          count: procedures.length,
          procedures,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_procedure_columns
// ============================================================================

server.registerTool(
  'get_procedure_columns',
  {
    title: 'Get Procedure Columns',
    description: 'Get parameter and column information for a stored procedure.',
    inputSchema: {
      ...connectionSchema,
      procedure: z.string().min(1).describe('Stored procedure name.'),
      schema: z.string().nullable().optional().describe('Optional schema name.'),
    },
  },
  async ({ dsn, username, password, procedure, schema }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const result = await (conn as any).procedureColumns(null, schema ?? null, procedure, '%');
        const rows = normalizeRows<any>(result);
        
        const columns = rows.map((r) => ({
          procedure: r.PROCEDURE_NAME ?? r.procedure_name ?? procedure,
          column: r.COLUMN_NAME ?? r.column_name ?? null,
          columnType: r.COLUMN_TYPE ?? r.column_type ?? null, // 1=IN, 2=INOUT, 3=RESULT, 4=OUT, 5=RETURN
          dataType: r.DATA_TYPE ?? r.data_type ?? null,
          typeName: r.TYPE_NAME ?? r.type_name ?? null,
          precision: r.PRECISION ?? r.precision ?? null,
          scale: r.SCALE ?? r.scale ?? null,
          nullable: r.NULLABLE ?? r.nullable ?? null,
          remarks: r.REMARKS ?? r.remarks ?? null,
        }));
        
        const payload = {
          procedure,
          schema: schema ?? null,
          columns,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: execute_procedure
// ============================================================================

server.registerTool(
  'execute_procedure',
  {
    title: 'Execute Stored Procedure',
    description: 'Execute a stored procedure with optional parameters.',
    inputSchema: {
      ...connectionSchema,
      procedure: z.string().min(1).describe('Stored procedure name to execute.'),
      parameters: z.array(z.any()).optional().describe('Array of parameter values in order.'),
    },
  },
  async ({ dsn, username, password, procedure, parameters }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        // Build CALL statement
        const params = parameters ?? [];
        const placeholders = params.map(() => '?').join(', ');
        const sql = placeholders 
          ? `CALL ${procedure}(${placeholders})`
          : `CALL ${procedure}()`;
        
        // Execute with parameters bound directly via query
        const result = params.length > 0 
          ? await conn.query(sql, params)
          : await conn.query(sql);
        
        const rows = normalizeRows(result);
        
        const payload = {
          procedure,
          parameters: params,
          sql,
          rowCount: rows.length,
          rows,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_table_statistics
// ============================================================================

server.registerTool(
  'get_table_statistics',
  {
    title: 'Get Table Statistics',
    description: 'Get cardinality and statistics for a table.',
    inputSchema: {
      ...connectionSchema,
      table: z.string().min(1).describe('Table name to get statistics for.'),
      schema: z.string().nullable().optional().describe('Optional schema name.'),
    },
  },
  async ({ dsn, username, password, table, schema }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        // Use statistics call - SQL_INDEX_ALL (1) to get all statistics
        const result = await (conn as any).indexes(null, schema ?? null, table, 1, 0);
        const rows = normalizeRows<any>(result);
        
        // Find table statistics (TYPE = 0 is table statistics)
        const tableStats = rows.filter((r) => (r.TYPE ?? r.type) === 0);
        const indexStats = rows.filter((r) => (r.TYPE ?? r.type) !== 0);
        
        const payload = {
          table,
          schema: schema ?? null,
          tableStatistics: tableStats.map((r) => ({
            cardinality: r.CARDINALITY ?? r.cardinality ?? null,
            pages: r.PAGES ?? r.pages ?? null,
          })),
          indexStatistics: indexStats.map((r) => ({
            indexName: r.INDEX_NAME ?? r.index_name ?? null,
            column: r.COLUMN_NAME ?? r.column_name ?? null,
            cardinality: r.CARDINALITY ?? r.cardinality ?? null,
            pages: r.PAGES ?? r.pages ?? null,
          })),
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_type_info
// ============================================================================

server.registerTool(
  'get_type_info',
  {
    title: 'Get Data Type Info',
    description: 'Get information about supported SQL data types in the database.',
    inputSchema: {
      ...connectionSchema,
      dataType: z.number().int().optional().describe('Optional SQL data type code to filter. Leave empty for all types.'),
    },
  },
  async ({ dsn, username, password, dataType }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const result = await (conn as any).typeInfo(dataType ?? null);
        const rows = normalizeRows<any>(result);
        
        const types = rows.map((r) => ({
          typeName: r.TYPE_NAME ?? r.type_name ?? null,
          dataType: r.DATA_TYPE ?? r.data_type ?? null,
          columnSize: r.COLUMN_SIZE ?? r.column_size ?? null,
          literalPrefix: r.LITERAL_PREFIX ?? r.literal_prefix ?? null,
          literalSuffix: r.LITERAL_SUFFIX ?? r.literal_suffix ?? null,
          createParams: r.CREATE_PARAMS ?? r.create_params ?? null,
          nullable: r.NULLABLE ?? r.nullable ?? null,
          caseSensitive: r.CASE_SENSITIVE ?? r.case_sensitive ?? null,
          searchable: r.SEARCHABLE ?? r.searchable ?? null,
          unsigned: r.UNSIGNED_ATTRIBUTE ?? r.unsigned_attribute ?? null,
          autoIncrement: r.AUTO_UNIQUE_VALUE ?? r.auto_unique_value ?? null,
        }));
        
        const payload = {
          dataTypeFilter: dataType ?? 'all',
          count: types.length,
          types,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_catalogs
// ============================================================================

server.registerTool(
  'get_catalogs',
  {
    title: 'Get Catalogs',
    description: 'List available database catalogs.',
    inputSchema: connectionSchema,
  },
  async ({ dsn, username, password }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        // Get catalogs using special call to tables()
        const result = await (conn as any).tables('%', '', '', '');
        const rows = normalizeRows<any>(result);
        
        // Extract unique catalogs
        const catalogs = [...new Set(rows.map((r) => r.TABLE_CAT ?? r.table_cat).filter(Boolean))];
        
        const payload = {
          count: catalogs.length,
          catalogs,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_schemas
// ============================================================================

server.registerTool(
  'get_schemas',
  {
    title: 'Get Schemas',
    description: 'List available database schemas.',
    inputSchema: {
      ...connectionSchema,
      catalog: z.string().nullable().optional().describe('Optional catalog filter.'),
    },
  },
  async ({ dsn, username, password, catalog }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        // Get schemas using special call to tables()
        const result = await (conn as any).tables(catalog ?? '', '%', '', '');
        const rows = normalizeRows<any>(result);
        
        // Extract unique schemas
        const schemas = [...new Set(rows.map((r) => r.TABLE_SCHEM ?? r.table_schem).filter(Boolean))];
        
        const payload = {
          catalog: catalog ?? null,
          count: schemas.length,
          schemas,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: execute_batch
// ============================================================================

server.registerTool(
  'execute_batch',
  {
    title: 'Execute SQL Batch',
    description: 'Execute multiple SQL statements in sequence. Each statement is executed separately.',
    inputSchema: {
      ...connectionSchema,
      statements: z.array(z.string().min(1)).min(1).describe('Array of SQL statements to execute in order.'),
      stopOnError: z.boolean().optional().describe('Stop execution on first error. Default: true.'),
    },
  },
  async ({ dsn, username, password, statements, stopOnError = true }) => {
    const results: Array<{
      index: number;
      sql: string;
      success: boolean;
      rowCount?: number;
      rows?: unknown[];
      error?: string;
    }> = [];
    
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        for (let i = 0; i < statements.length; i++) {
          const sql = statements[i];
          try {
            const result = await conn.query(sql);
            const rows = normalizeRows(result);
            results.push({
              index: i,
              sql,
              success: true,
              rowCount: rows.length,
              rows,
            });
          } catch (error) {
            results.push({
              index: i,
              sql,
              success: false,
              error: error instanceof Error ? error.message : String(error),
            });
            if (stopOnError) {
              break;
            }
          }
        }
        
        const payload = {
          totalStatements: statements.length,
          executedStatements: results.length,
          successCount: results.filter(r => r.success).length,
          failureCount: results.filter(r => !r.success).length,
          results,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_table_sample
// ============================================================================

server.registerTool(
  'get_table_sample',
  {
    title: 'Get Table Sample',
    description: 'Retrieve a sample of rows from a table for quick data inspection.',
    inputSchema: {
      ...connectionSchema,
      table: z.string().min(1).describe('Table name to sample.'),
      limit: z.number().int().positive().optional().describe('Number of rows to return. Default: 10.'),
      columns: z.array(z.string()).optional().describe('Specific columns to return. Leave empty for all columns.'),
    },
  },
  async ({ dsn, username, password, table, limit = 10, columns }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        const columnList = columns && columns.length > 0 ? columns.join(', ') : '*';
        // Pervasive SQL uses TOP for limiting rows
        const sql = `SELECT TOP ${limit} ${columnList} FROM ${table}`;
        
        const result = await conn.query(sql);
        const rows = normalizeRows(result);
        
        const payload = {
          table,
          sql,
          rowCount: rows.length,
          rows,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Tool: get_row_count
// ============================================================================

server.registerTool(
  'get_row_count',
  {
    title: 'Get Row Count',
    description: 'Get the number of rows in a table, optionally with a WHERE condition.',
    inputSchema: {
      ...connectionSchema,
      table: z.string().min(1).describe('Table name to count rows for.'),
      where: z.string().optional().describe('Optional WHERE clause (without the WHERE keyword).'),
    },
  },
  async ({ dsn, username, password, table, where }) => {
    try {
      const conn = await openConnection({ dsn, username, password });
      try {
        let sql = `SELECT COUNT(*) AS row_count FROM ${table}`;
        if (where) {
          sql += ` WHERE ${where}`;
        }
        
        const result = await conn.query(sql);
        const rows = normalizeRows(result) as Record<string, unknown>[];
        const firstRow = rows[0] ?? {};
        const count = (firstRow.row_count ?? firstRow['COUNT(*)'] ?? firstRow['count(*)'] ?? 0) as number;
        
        const payload = {
          table,
          where: where ?? null,
          sql,
          rowCount: count,
        };
        
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } finally {
        await conn.close();
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }
);

// ============================================================================
// Server Startup
// ============================================================================

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  
  // Log to stderr (won't interfere with MCP protocol)
  console.error('Pervasive SQL MCP Server started');
  console.error(`DSN from environment: ${process.env.PERVASIVE_DSN ?? '(not set)'}`);
}

main().catch((err) => {
  console.error('Pervasive SQL MCP server failed:', err);
  process.exit(1);
});

