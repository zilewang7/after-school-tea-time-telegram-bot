import type { Transaction } from '@sequelize/core';
import { sequelize } from './config.js';

export type DbTransaction = Transaction;

/** Run database work inside a managed SQLite transaction. */
export const runInTransaction = <T>(work: (transaction: DbTransaction) => Promise<T>): Promise<T> =>
    sequelize.transaction(work);
