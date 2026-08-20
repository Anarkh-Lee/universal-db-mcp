import { beforeEach, describe, expect, it, vi } from 'vitest';

const createPoolMock = vi.hoisted(() => vi.fn());

vi.mock('mysql2/promise', () => ({
  default: {
    createPool: createPoolMock,
  },
}));

import { OceanBaseAdapter } from '../../src/adapters/oceanbase';

function createMockPool(query: ReturnType<typeof vi.fn>) {
  return {
    query,
    execute: vi.fn(),
    end: vi.fn().mockResolvedValue(undefined),
  };
}

describe('OceanBase Oracle 兼容模式', () => {
  beforeEach(() => {
    createPoolMock.mockReset();
  });

  it('保持 MySQL 模式的连接和 Schema 查询行为', async () => {
    const query = vi.fn().mockImplementation(async (sql: string) => {
      if (sql === 'SELECT 1 FROM DUAL') return [[], []];
      if (sql.includes('SYS_CONTEXT')) throw new Error('ER_PARSE_ERROR');
      if (sql.includes('SELECT VERSION()')) return [[{ version: 'OceanBase 4.2' }], []];
      if (sql.includes('SELECT DATABASE()')) return [[{ db: 'test' }], []];
      if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
        return [[{
          TABLE_NAME: 'users',
          COLUMN_NAME: 'id',
          COLUMN_TYPE: 'bigint',
          IS_NULLABLE: 'NO',
          COLUMN_DEFAULT: null,
          COLUMN_KEY: 'PRI',
          COLUMN_COMMENT: '主键',
          ORDINAL_POSITION: 1,
        }], []];
      }
      if (sql.includes('INFORMATION_SCHEMA.STATISTICS')) return [[], []];
      if (sql.includes('INFORMATION_SCHEMA.TABLES')) {
        return [[{ TABLE_NAME: 'users', TABLE_ROWS: 1, TABLE_COMMENT: '用户表' }], []];
      }
      if (sql.includes('INFORMATION_SCHEMA.KEY_COLUMN_USAGE')) return [[], []];
      throw new Error(`未处理的 SQL: ${sql}`);
    });
    const pool = createMockPool(query);
    createPoolMock.mockReturnValue(pool);

    const adapter = new OceanBaseAdapter({
      host: 'localhost',
      port: 2881,
      user: 'root@test',
      password: 'password',
      database: 'test',
    });

    await adapter.connect();
    const schema = await adapter.getSchema();

    expect(query).toHaveBeenCalledWith('SELECT 1 FROM DUAL');
    expect(schema.databaseName).toBe('test');
    expect(schema.tables).toHaveLength(1);
    expect(schema.tables[0].primaryKeys).toEqual(['id']);
  });

  it('自动识别 Oracle 模式并使用 Oracle 数据字典', async () => {
    const query = vi.fn().mockImplementation(async (sql: string) => {
      if (sql === 'SELECT 1 FROM DUAL') return [[{ 1: 1 }], []];
      if (sql.includes('SYS_CONTEXT')) return [[{ CURRENT_SCHEMA: 'APP_USER' }], []];
      if (sql.includes('V$VERSION')) return [[{ VERSION: 'OceanBase 4.2 Oracle Mode' }], []];
      if (sql === 'SELECT USER AS DB FROM DUAL') return [[{ DB: 'APP_USER' }], []];
      if (sql.includes('FROM USER_TAB_COLUMNS')) {
        return [[{
          TABLE_NAME: 'ASSET',
          COLUMN_NAME: 'ID',
          COLUMN_TYPE: 'NUMBER(20,0)',
          IS_NULLABLE: 'NO',
          COLUMN_DEFAULT: null,
          COLUMN_KEY: 'PRI',
          COLUMN_COMMENT: '主键',
          ORDINAL_POSITION: 1,
        }], []];
      }
      if (sql.includes('FROM USER_INDEXES')) return [[], []];
      if (sql.includes('FROM USER_TABLES')) {
        return [[{ TABLE_NAME: 'ASSET', TABLE_ROWS: 2, TABLE_COMMENT: '资产表' }], []];
      }
      if (sql.includes("cons.CONSTRAINT_TYPE = 'R'")) return [[], []];
      throw new Error(`未处理的 SQL: ${sql}`);
    });
    const pool = createMockPool(query);
    createPoolMock.mockReturnValue(pool);

    const adapter = new OceanBaseAdapter({
      host: 'localhost',
      port: 2881,
      user: 'app_user@oracle_tenant',
      password: 'password',
    });

    await adapter.connect();
    const schema = await adapter.getSchema();

    expect(schema.databaseName).toBe('APP_USER');
    expect(schema.version).toBe('OceanBase 4.2 Oracle Mode');
    expect(schema.tables[0]).toMatchObject({
      name: 'ASSET',
      comment: '资产表',
      primaryKeys: ['ID'],
      estimatedRows: 2,
    });
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INFORMATION_SCHEMA'))).toBe(false);
  });

  it('Oracle 模式在传入 database 时去掉 database 重连', async () => {
    const badDatabaseError = Object.assign(new Error('Unknown database'), {
      code: 'ER_BAD_DB_ERROR',
    });
    const initialPool = createMockPool(vi.fn().mockRejectedValue(badDatabaseError));
    const oracleQuery = vi.fn().mockImplementation(async (sql: string) => {
      if (sql === 'SELECT 1 FROM DUAL') return [[{ 1: 1 }], []];
      if (sql.includes('SYS_CONTEXT')) return [[{ CURRENT_SCHEMA: 'APP_USER' }], []];
      throw new Error(`未处理的 SQL: ${sql}`);
    });
    const oraclePool = createMockPool(oracleQuery);
    createPoolMock.mockReturnValueOnce(initialPool).mockReturnValueOnce(oraclePool);

    const adapter = new OceanBaseAdapter({
      host: 'localhost',
      port: 2881,
      user: 'app_user@oracle_tenant',
      password: 'password',
      database: 'oracle_tenant',
    });

    await expect(adapter.connect()).resolves.toBeUndefined();

    expect(initialPool.end).toHaveBeenCalledOnce();
    expect(createPoolMock.mock.calls[0][0].database).toBe('oracle_tenant');
    expect(createPoolMock.mock.calls[1][0].database).toBeUndefined();
  });

  it('MySQL 模式的错误 database 不会被回退逻辑掩盖', async () => {
    const badDatabaseError = Object.assign(new Error('Unknown database'), {
      code: 'ER_BAD_DB_ERROR',
    });
    const initialPool = createMockPool(vi.fn().mockRejectedValue(badDatabaseError));
    const mysqlQuery = vi.fn().mockImplementation(async (sql: string) => {
      if (sql === 'SELECT 1 FROM DUAL') return [[{ 1: 1 }], []];
      if (sql.includes('SYS_CONTEXT')) throw new Error('ER_PARSE_ERROR');
      throw new Error(`未处理的 SQL: ${sql}`);
    });
    const mysqlPool = createMockPool(mysqlQuery);
    createPoolMock.mockReturnValueOnce(initialPool).mockReturnValueOnce(mysqlPool);

    const adapter = new OceanBaseAdapter({
      host: 'localhost',
      port: 2881,
      user: 'root@test',
      password: 'password',
      database: 'missing_database',
    });

    await expect(adapter.connect()).rejects.toThrow('Unknown database');
    expect(mysqlPool.end).toHaveBeenCalledOnce();
  });
});
