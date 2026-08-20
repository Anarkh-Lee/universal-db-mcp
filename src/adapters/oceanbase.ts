/**
 * OceanBase 数据库适配器
 * 使用 mysql2 驱动实现 DbAdapter 接口
 * 支持 OceanBase MySQL 和 Oracle 两种兼容模式
 *
 * 性能优化：使用批量查询获取 Schema 信息，避免 N+1 查询问题
 * 连接管理：使用连接池 + TCP Keep-Alive + 断线自动重试，确保长连接稳定性
 */

import mysql from 'mysql2/promise';
import type { ExecuteValues } from 'mysql2';
import type {
  DbAdapter,
  QueryResult,
  SchemaInfo,
  TableInfo,
  ColumnInfo,
  IndexInfo,
  ForeignKeyInfo,
  RelationshipInfo,
} from '../types/adapter.js';
import { isWriteOperation as checkWriteOperation } from '../utils/safety.js';

export class OceanBaseAdapter implements DbAdapter {
  private pool: mysql.Pool | null = null;
  private oracleMode = false;
  private config: {
    host: string;
    port: number;
    user?: string;
    password?: string;
    database?: string;
  };

  constructor(config: {
    host: string;
    port: number;
    user?: string;
    password?: string;
    database?: string;
  }) {
    this.config = config;
  }

  /**
   * 检测是否为连接断开类错误
   */
  private isConnectionError(error: unknown): boolean {
    const msg = String((error as any)?.message || '');
    return /closed state|ECONNRESET|EPIPE|ETIMEDOUT|PROTOCOL_CONNECTION_LOST|Connection lost|ECONNREFUSED/.test(msg);
  }

  /**
   * 带断线重试的操作包装器（连接池会自动提供新连接）
   */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (this.isConnectionError(error)) {
        return await fn();
      }
      throw error;
    }
  }

  /**
   * 创建 OceanBase 连接池
   */
  private createPool(database?: string): mysql.Pool {
    return mysql.createPool({
      host: this.config.host,
      port: this.config.port,
      user: this.config.user,
      password: this.config.password,
      database,
      multipleStatements: false,
      waitForConnections: true,
      connectionLimit: 3,
      maxIdle: 1,
      idleTimeout: 60000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 30000,
    });
  }

  /**
   * 探测当前租户的兼容模式
   */
  private async detectCompatibilityMode(): Promise<void> {
    try {
      const [rows] = await this.pool!.query(
        "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS CURRENT_SCHEMA FROM DUAL"
      );
      this.oracleMode = Boolean((rows as any[])[0]?.CURRENT_SCHEMA);
    } catch (error) {
      if (this.isConnectionError(error)) {
        throw error;
      }
      this.oracleMode = false;
    }
  }

  /**
   * 初始化连接池并执行探活及兼容模式检测
   */
  private async initializePool(database?: string): Promise<void> {
    this.pool = this.createPool(database);
    await this.pool.query('SELECT 1 FROM DUAL');
    await this.detectCompatibilityMode();
  }

  /**
   * 关闭当前连接池
   */
  private async closePool(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  /**
   * 连接到 OceanBase 数据库
   */
  async connect(): Promise<void> {
    try {
      try {
        await this.initializePool(this.config.database);
      } catch (error) {
        const canRetryWithoutDatabase =
          Boolean(this.config.database) && (error as any)?.code === 'ER_BAD_DB_ERROR';

        if (!canRetryWithoutDatabase) {
          throw error;
        }

        // Oracle 模式没有 MySQL database 概念，去掉 database 后重试并确认租户模式
        await this.closePool();
        await this.initializePool();

        if (!this.oracleMode) {
          throw error;
        }
      }
    } catch (error) {
      await this.closePool();
      throw new Error(
        `OceanBase 连接失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * 断开数据库连接
   */
  async disconnect(): Promise<void> {
    await this.closePool();
    this.oracleMode = false;
  }

  /**
   * 执行 SQL 查询
   */
  async executeQuery(query: string, params?: unknown[]): Promise<QueryResult> {
    if (!this.pool) {
      throw new Error('数据库未连接');
    }

    const startTime = Date.now();

    try {
      const [rows, fields] = await this.withRetry(() =>
        this.pool!.execute(query, params as ExecuteValues | undefined)
      );
      const executionTime = Date.now() - startTime;

      // 处理不同类型的查询结果
      if (Array.isArray(rows)) {
        return {
          rows: rows as Record<string, unknown>[],
          executionTime,
          metadata: {
            fieldCount: fields?.length || 0,
          },
        };
      } else {
        // INSERT/UPDATE/DELETE 等操作
        const result = rows as mysql.ResultSetHeader;
        return {
          rows: [],
          affectedRows: result.affectedRows,
          executionTime,
          metadata: {
            insertId: result.insertId,
            changedRows: result.changedRows,
          },
        };
      }
    } catch (error) {
      throw new Error(
        `查询执行失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * 获取数据库结构信息（批量查询优化版本）
   */
  async getSchema(): Promise<SchemaInfo> {
    if (!this.pool) {
      throw new Error('数据库未连接');
    }

    try {
      return await this.withRetry(() => this._getSchemaImpl());
    } catch (error) {
      throw new Error(
        `获取数据库结构失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * 获取数据库结构信息的实际实现
   */
  private async _getSchemaImpl(): Promise<SchemaInfo> {
    if (this.oracleMode) {
      return this.getOracleSchema();
    }

    // 获取数据库版本
    const [versionRows] = await this.pool!.query('SELECT VERSION() as version');
    const version = (versionRows as any[])[0]?.version || 'unknown';

    // 获取当前数据库名
    const [dbRows] = await this.pool!.query('SELECT DATABASE() as db');
    const databaseName = (dbRows as any[])[0]?.db || this.config.database || 'unknown';

    // 批量获取所有表的列信息
    const [allColumns] = await this.pool!.query(`
      SELECT
        TABLE_NAME,
        COLUMN_NAME,
        COLUMN_TYPE,
        IS_NULLABLE,
        COLUMN_DEFAULT,
        COLUMN_KEY,
        COLUMN_COMMENT,
        ORDINAL_POSITION
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
      ORDER BY TABLE_NAME, ORDINAL_POSITION
    `) as [mysql.RowDataPacket[], mysql.FieldPacket[]];

    // 批量获取所有表的索引信息
    const [allIndexes] = await this.pool!.query(`
      SELECT
        TABLE_NAME,
        INDEX_NAME,
        COLUMN_NAME,
        NON_UNIQUE,
        SEQ_IN_INDEX
      FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
      ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX
    `) as [mysql.RowDataPacket[], mysql.FieldPacket[]];

    // 批量获取所有表的行数估算和表注释
    const [allStats] = await this.pool!.query(`
      SELECT
        TABLE_NAME,
        TABLE_ROWS,
        TABLE_COMMENT
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_TYPE = 'BASE TABLE'
    `) as [mysql.RowDataPacket[], mysql.FieldPacket[]];

    // 批量获取所有外键信息
    let allForeignKeys: mysql.RowDataPacket[] = [];
    try {
      const [fkRows] = await this.pool!.query(`
        SELECT
          kcu.TABLE_NAME,
          kcu.CONSTRAINT_NAME,
          kcu.COLUMN_NAME,
          kcu.REFERENCED_TABLE_NAME,
          kcu.REFERENCED_COLUMN_NAME,
          kcu.ORDINAL_POSITION,
          rc.DELETE_RULE,
          rc.UPDATE_RULE
        FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
        JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
          ON kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
          AND kcu.TABLE_SCHEMA = rc.CONSTRAINT_SCHEMA
        WHERE kcu.TABLE_SCHEMA = DATABASE()
          AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION
      `) as [mysql.RowDataPacket[], mysql.FieldPacket[]];
      allForeignKeys = fkRows;
    } catch (error) {
      // 外键查询失败时忽略，返回空数组
      console.error('获取外键信息失败，跳过:', error instanceof Error ? error.message : String(error));
    }

    // 在内存中组装数据
    return this.assembleSchema(databaseName, version, allColumns, allIndexes, allStats, allForeignKeys);
  }

  /**
   * 获取 Oracle 兼容租户的数据库结构
   */
  private async getOracleSchema(): Promise<SchemaInfo> {
    const [versionRows] = await this.pool!.query(
      'SELECT BANNER AS VERSION FROM V$VERSION WHERE ROWNUM = 1'
    );
    const version =
      (versionRows as any[])[0]?.VERSION || (versionRows as any[])[0]?.version || 'unknown';

    const [userRows] = await this.pool!.query('SELECT USER AS DB FROM DUAL');
    const databaseName =
      (userRows as any[])[0]?.DB ||
      (userRows as any[])[0]?.db ||
      this.config.user ||
      'unknown';

    const [allColumns] = await this.pool!.query(`
      SELECT
        c.TABLE_NAME,
        c.COLUMN_NAME,
        CASE
          WHEN c.DATA_TYPE IN ('CHAR', 'VARCHAR2', 'NCHAR', 'NVARCHAR2', 'RAW')
            THEN c.DATA_TYPE || '(' || c.DATA_LENGTH || ')'
          WHEN c.DATA_TYPE = 'NUMBER' AND c.DATA_PRECISION IS NOT NULL
            THEN c.DATA_TYPE || '(' || c.DATA_PRECISION ||
              CASE WHEN c.DATA_SCALE IS NOT NULL THEN ',' || c.DATA_SCALE ELSE '' END || ')'
          ELSE c.DATA_TYPE
        END AS COLUMN_TYPE,
        CASE c.NULLABLE WHEN 'Y' THEN 'YES' ELSE 'NO' END AS IS_NULLABLE,
        c.DATA_DEFAULT AS COLUMN_DEFAULT,
        CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 'PRI' ELSE '' END AS COLUMN_KEY,
        cc.COMMENTS AS COLUMN_COMMENT,
        c.COLUMN_ID AS ORDINAL_POSITION
      FROM USER_TAB_COLUMNS c
      LEFT JOIN USER_COL_COMMENTS cc
        ON c.TABLE_NAME = cc.TABLE_NAME AND c.COLUMN_NAME = cc.COLUMN_NAME
      LEFT JOIN (
        SELECT cols.TABLE_NAME, cols.COLUMN_NAME
        FROM USER_CONSTRAINTS cons
        JOIN USER_CONS_COLUMNS cols ON cons.CONSTRAINT_NAME = cols.CONSTRAINT_NAME
        WHERE cons.CONSTRAINT_TYPE = 'P'
      ) pk ON c.TABLE_NAME = pk.TABLE_NAME AND c.COLUMN_NAME = pk.COLUMN_NAME
      ORDER BY c.TABLE_NAME, c.COLUMN_ID
    `) as [mysql.RowDataPacket[], mysql.FieldPacket[]];

    const [allIndexes] = await this.pool!.query(`
      SELECT
        i.TABLE_NAME,
        i.INDEX_NAME,
        ic.COLUMN_NAME,
        CASE i.UNIQUENESS WHEN 'UNIQUE' THEN 0 ELSE 1 END AS NON_UNIQUE,
        ic.COLUMN_POSITION AS SEQ_IN_INDEX
      FROM USER_INDEXES i
      JOIN USER_IND_COLUMNS ic ON i.INDEX_NAME = ic.INDEX_NAME
      WHERE NOT EXISTS (
        SELECT 1
        FROM USER_CONSTRAINTS cons
        WHERE cons.CONSTRAINT_TYPE = 'P' AND cons.INDEX_NAME = i.INDEX_NAME
      )
      ORDER BY i.TABLE_NAME, i.INDEX_NAME, ic.COLUMN_POSITION
    `) as [mysql.RowDataPacket[], mysql.FieldPacket[]];

    const [allStats] = await this.pool!.query(`
      SELECT
        t.TABLE_NAME,
        t.NUM_ROWS AS TABLE_ROWS,
        c.COMMENTS AS TABLE_COMMENT
      FROM USER_TABLES t
      LEFT JOIN USER_TAB_COMMENTS c ON t.TABLE_NAME = c.TABLE_NAME
    `) as [mysql.RowDataPacket[], mysql.FieldPacket[]];

    let allForeignKeys: mysql.RowDataPacket[] = [];
    try {
      const [fkRows] = await this.pool!.query(`
        SELECT
          cons.TABLE_NAME,
          cons.CONSTRAINT_NAME,
          cols.COLUMN_NAME,
          ref_cons.TABLE_NAME AS REFERENCED_TABLE_NAME,
          ref_cols.COLUMN_NAME AS REFERENCED_COLUMN_NAME,
          cols.POSITION AS ORDINAL_POSITION,
          cons.DELETE_RULE,
          NULL AS UPDATE_RULE
        FROM USER_CONSTRAINTS cons
        JOIN USER_CONS_COLUMNS cols ON cons.CONSTRAINT_NAME = cols.CONSTRAINT_NAME
        JOIN USER_CONSTRAINTS ref_cons
          ON cons.R_CONSTRAINT_NAME = ref_cons.CONSTRAINT_NAME
        JOIN USER_CONS_COLUMNS ref_cols
          ON ref_cons.CONSTRAINT_NAME = ref_cols.CONSTRAINT_NAME
          AND cols.POSITION = ref_cols.POSITION
        WHERE cons.CONSTRAINT_TYPE = 'R'
        ORDER BY cons.TABLE_NAME, cons.CONSTRAINT_NAME, cols.POSITION
      `) as [mysql.RowDataPacket[], mysql.FieldPacket[]];
      allForeignKeys = fkRows;
    } catch (error) {
      console.error(
        '获取外键信息失败，跳过:',
        error instanceof Error ? error.message : String(error)
      );
    }

    return this.assembleSchema(
      databaseName,
      version,
      allColumns,
      allIndexes,
      allStats,
      allForeignKeys
    );
  }

  /**
   * 组装 Schema 信息
   */
  private assembleSchema(
    databaseName: string,
    version: string,
    allColumns: mysql.RowDataPacket[],
    allIndexes: mysql.RowDataPacket[],
    allStats: mysql.RowDataPacket[],
    allForeignKeys: mysql.RowDataPacket[]
  ): SchemaInfo {
    const columnsByTable = new Map<string, ColumnInfo[]>();
    const primaryKeysByTable = new Map<string, string[]>();

    for (const col of allColumns) {
      const tableName = col.TABLE_NAME;

      if (!columnsByTable.has(tableName)) {
        columnsByTable.set(tableName, []);
        primaryKeysByTable.set(tableName, []);
      }

      columnsByTable.get(tableName)!.push({
        name: col.COLUMN_NAME,
        type: col.COLUMN_TYPE,
        nullable: col.IS_NULLABLE === 'YES',
        defaultValue: col.COLUMN_DEFAULT,
        comment: col.COLUMN_COMMENT || undefined,
      });

      if (col.COLUMN_KEY === 'PRI') {
        primaryKeysByTable.get(tableName)!.push(col.COLUMN_NAME);
      }
    }

    const indexesByTable = new Map<string, Map<string, { columns: string[]; unique: boolean }>>();

    for (const idx of allIndexes) {
      const tableName = idx.TABLE_NAME;
      const indexName = idx.INDEX_NAME;

      if (indexName === 'PRIMARY') continue;

      if (!indexesByTable.has(tableName)) {
        indexesByTable.set(tableName, new Map());
      }

      const tableIndexes = indexesByTable.get(tableName)!;

      if (!tableIndexes.has(indexName)) {
        tableIndexes.set(indexName, {
          columns: [],
          unique: idx.NON_UNIQUE === 0,
        });
      }

      tableIndexes.get(indexName)!.columns.push(idx.COLUMN_NAME);
    }

    const rowsByTable = new Map<string, number>();
    const commentsByTable = new Map<string, string>();
    for (const stat of allStats) {
      rowsByTable.set(stat.TABLE_NAME, stat.TABLE_ROWS || 0);
      if (stat.TABLE_COMMENT) {
        commentsByTable.set(stat.TABLE_NAME, stat.TABLE_COMMENT);
      }
    }

    // 按表名分组外键信息
    const foreignKeysByTable = new Map<string, Map<string, { columns: string[]; referencedTable: string; referencedColumns: string[]; onDelete?: string; onUpdate?: string }>>();
    const relationships: RelationshipInfo[] = [];

    for (const fk of allForeignKeys) {
      const tableName = fk.TABLE_NAME;
      const constraintName = fk.CONSTRAINT_NAME;

      if (!foreignKeysByTable.has(tableName)) {
        foreignKeysByTable.set(tableName, new Map());
      }

      const tableForeignKeys = foreignKeysByTable.get(tableName)!;

      if (!tableForeignKeys.has(constraintName)) {
        tableForeignKeys.set(constraintName, {
          columns: [],
          referencedTable: fk.REFERENCED_TABLE_NAME,
          referencedColumns: [],
          onDelete: fk.DELETE_RULE,
          onUpdate: fk.UPDATE_RULE,
        });
      }

      const fkInfo = tableForeignKeys.get(constraintName)!;
      fkInfo.columns.push(fk.COLUMN_NAME);
      fkInfo.referencedColumns.push(fk.REFERENCED_COLUMN_NAME);
    }

    // 生成全局关系视图
    for (const [tableName, tableForeignKeys] of foreignKeysByTable.entries()) {
      for (const [constraintName, fkInfo] of tableForeignKeys.entries()) {
        relationships.push({
          fromTable: tableName,
          fromColumns: fkInfo.columns,
          toTable: fkInfo.referencedTable,
          toColumns: fkInfo.referencedColumns,
          type: 'many-to-one',
          constraintName,
        });
      }
    }

    const tableInfos: TableInfo[] = [];

    for (const [tableName, columns] of columnsByTable.entries()) {
      const tableIndexes = indexesByTable.get(tableName);
      const indexInfos: IndexInfo[] = [];

      if (tableIndexes) {
        for (const [indexName, indexData] of tableIndexes.entries()) {
          indexInfos.push({
            name: indexName,
            columns: indexData.columns,
            unique: indexData.unique,
          });
        }
      }

      // 组装外键信息
      const tableForeignKeys = foreignKeysByTable.get(tableName);
      const foreignKeyInfos: ForeignKeyInfo[] = [];

      if (tableForeignKeys) {
        for (const [constraintName, fkData] of tableForeignKeys.entries()) {
          foreignKeyInfos.push({
            name: constraintName,
            columns: fkData.columns,
            referencedTable: fkData.referencedTable,
            referencedColumns: fkData.referencedColumns,
            onDelete: fkData.onDelete,
            onUpdate: fkData.onUpdate,
          });
        }
      }

      tableInfos.push({
        name: tableName,
        comment: commentsByTable.get(tableName) || undefined,
        columns,
        primaryKeys: primaryKeysByTable.get(tableName) || [],
        indexes: indexInfos,
        foreignKeys: foreignKeyInfos.length > 0 ? foreignKeyInfos : undefined,
        estimatedRows: rowsByTable.get(tableName) || 0,
      });
    }

    tableInfos.sort((a, b) => a.name.localeCompare(b.name));

    return {
      databaseType: 'oceanbase',
      databaseName,
      tables: tableInfos,
      version,
      relationships: relationships.length > 0 ? relationships : undefined,
    };
  }

  /**
   * 检查是否为写操作
   */
  isWriteOperation(query: string): boolean {
    return checkWriteOperation(query);
  }
}
