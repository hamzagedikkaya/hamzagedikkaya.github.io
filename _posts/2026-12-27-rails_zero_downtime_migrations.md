---
layout: post
title: "Zero-Downtime Rails Migrations: What Each Schema Change Blocks in PostgreSQL"
author: Hamza Gedikkaya
categories:
  - PostgreSQL
  - Migrations
description: "A 1 ms Rails migration that blocked a table for 9 seconds, reproduced. What each schema change locks in PostgreSQL, and the safe version of each."
cover:
  motif: stack
  palette: aqua
  label: "Lock <em>→</em> Queue"
tags:
  - Ruby on Rails
  - PostgreSQL
  - Migrations
  - Zero Downtime
  - Database Locks
---

Adding a nullable column to a table with ten million rows took 1.1 milliseconds when I measured it. The same migration, run again a moment later against the same table, blocked every read and every write on that table for 9.3 seconds. Nothing about the migration had changed. Another connection was holding a lock, and the migration got in line behind it.

Most advice about safe migrations comes as a list of rules: add indexes concurrently, don't add a foreign key in one step, backfill in batches. The rules are right. I find them easier to follow after seeing what breaking them costs, so I built a table, kept traffic running against it, ran each kind of migration both ways and recorded the longest any request had to wait.

Everything ran on Ruby 4.0.10, Rails 8.1.4.1 and PostgreSQL 17.11 on an M1 laptop. The schema is a toy I wrote for this post.

---

## Table of Contents

1. [The Setup](#1-the-setup)
2. [A 1 ms Migration That Blocked for 9 Seconds](#2-a-1-ms-migration-that-blocked-for-9-seconds)
3. [What Each Statement Locks](#3-what-each-statement-locks)
4. [Fail Fast, Then Retry](#4-fail-fast-then-retry)
5. [Indexes](#5-indexes)
6. [Constraints](#6-constraints)
7. [Defaults and Rewrites](#7-defaults-and-rewrites)
8. [Backfills](#8-backfills)
9. [The Application Is Part of the Migration](#9-the-application-is-part-of-the-migration)
10. [A Checker Helps, Up to a Point](#10-a-checker-helps-up-to-a-point)
11. [The Short Version](#11-the-short-version)
12. [What I Didn't Measure](#12-what-i-didnt-measure)

---

## 1. The Setup

Two tables, with 100,000 customers and 10,000,000 orders. The orders table is 888 MB of heap, 1.1 GB with its primary key:

```ruby
create_table :customers do |t|
  t.string :email, null: false
  t.timestamps
end

create_table :orders do |t|
  t.bigint :customer_id, null: false
  t.string :status
  t.integer :quantity, null: false, default: 1
  t.bigint :total_cents, null: false
  t.timestamps
end
```

There is no index on `customer_id`, no foreign key, and `status` is nullable. Those are the things the migrations below add.

Eight threads stand in for production traffic. Four read an order by primary key, four update one, and each call is timed:

```ruby
# lib/traffic.rb
def worker(kind)
  Thread.new do
    ActiveRecord::Base.connection_pool.with_connection do |connection|
      while @running
        id = rand(1..@max_id)
        started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        if kind == :read
          connection.select_value("SELECT total_cents FROM orders WHERE id = #{id}")
        else
          connection.execute("UPDATE orders SET updated_at = now() WHERE id = #{id}")
        end
        @samples << Sample.new(kind, (Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1000)
        sleep @pause
      end
    end
  end
end
```

Each experiment starts the traffic, runs one migration with `bin/rails db:migrate:up` in a separate process, the way a deploy would, and stops. For every run I report how long the migration took and the longest that a single read and a single write waited.

The baseline is the migration from the first paragraph, with nothing in its way:

```ruby
class AddMemoToOrders < ActiveRecord::Migration[8.1]
  def change
    add_column :orders, :memo, :string
  end
end
```

| | Migration | Longest read | Longest write |
|---|---|---|---|
| `add_column` | 1.1 ms | 27 ms | 14 ms |

A typical read took 0.4 ms and a typical write 0.6 ms. Anything up to about 30 ms in the tables below is the noise of eight threads sharing one Ruby process on a laptop. The numbers to watch are the ones in the hundreds and thousands.

---

## 2. A 1 ms Migration That Blocked for 9 Seconds

Now the same migration with one change to its surroundings. Another connection opens a transaction, reads from `orders`, and stays open for ten seconds:

```ruby
connection.transaction do
  connection.select_value("SELECT count(*) FROM orders WHERE id < 100")
  sleep 10
end
```

That is a console session someone left open, a slow report, or a background job that calls an HTTP API inside a transaction. It writes nothing and holds no row locks.

| | Migration | Longest read | Longest write |
|---|---|---|---|
| `add_column` | 1.1 ms | 27 ms | 14 ms |
| `add_column`, with that transaction open | 9.33 s | 9,330 ms | 9,330 ms |

All eight traffic threads stalled for the full 9.3 seconds. While it was happening I asked PostgreSQL who was waiting for whom, using `pg_stat_activity`, `pg_blocking_pids` and `pg_locks`. This is the output, with the query text shortened:

```text
report=79468  migration=79473  web-write=79477  web-read=79476

app        state                wait  blocked_by  secs  query
report     idle in transaction  Client {}          4.5  SELECT count(*) FROM orders WHERE id < 100
migration  active               Lock  {79468}      2.8  ALTER TABLE "orders" ADD "memo" character varying
web-write  active               Lock  {79473}      1.0  UPDATE orders SET updated_at = now() WHERE id = 43
web-read   active               Lock  {79473}      1.0  SELECT total_cents FROM orders WHERE id = 42

report     AccessShareLock        granted=true
migration  AccessExclusiveLock    granted=false
web-write  RowExclusiveLock       granted=false
web-read   AccessShareLock        granted=false
```

Read it from the top. The report holds `ACCESS SHARE`, the weakest table lock, the one every `SELECT` takes. `ALTER TABLE` needs `ACCESS EXCLUSIVE`, which conflicts with every other lock, so it waits for the report.

The last line is the outage. The web request's `SELECT` asks for the same `ACCESS SHARE` lock that the report already holds. The two are compatible, and it is still not granted. Its `blocked_by` column names the migration, not the report. PostgreSQL queues lock requests, and a new request that conflicts with one already waiting goes behind it.

So the migration did not run for nine seconds. It waited for nine seconds, and while it waited nothing else could touch the table.

> **How long a migration takes and how long it can block are two different numbers. The second one depends on the oldest transaction that has touched the table.**

---

## 3. What Each Statement Locks

Every schema change takes a lock on the table, and which lock decides what it blocks. I ran each statement in a transaction, read the locks it held from `pg_locks`, and rolled back. `CREATE INDEX CONCURRENTLY` cannot run in a transaction, so I sampled its locks from a second connection while it was building.

| Statement | Lock on `orders` | Blocks reads | Blocks writes |
|---|---|---|---|
| `ADD COLUMN`, `DROP COLUMN` | `ACCESS EXCLUSIVE` | yes | yes |
| `ALTER COLUMN ... TYPE` | `ACCESS EXCLUSIVE` | yes | yes |
| `ALTER COLUMN ... SET NOT NULL` | `ACCESS EXCLUSIVE` | yes | yes |
| `ADD CONSTRAINT ... CHECK ... NOT VALID` | `ACCESS EXCLUSIVE` | yes | yes |
| `CREATE INDEX` | `SHARE` | no | yes |
| `ADD FOREIGN KEY`, with or without `NOT VALID` | `SHARE ROW EXCLUSIVE`, on both tables | no | yes |
| `CREATE INDEX CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | no | no |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` | no | no |
| `UPDATE` | `ROW EXCLUSIVE`, plus a lock on each row it changes | no | on those rows |

Three things then decide the damage:

1. **How strong the lock is.** That is the table above.
2. **How long the statement works while holding it.** Changing the catalog takes a millisecond. Scanning or rewriting ten million rows does not.
3. **How long it waits to get it.** That was §2, and it applies to every "yes" in the table.

There is also a Rails detail that stretches the second point. Rails wraps each migration in a transaction. This is everything it sent for the baseline migration:

```sql
BEGIN
ALTER TABLE "orders" ADD "memo" character varying
INSERT INTO "schema_migrations" ("version") VALUES ('20261210000001') RETURNING "version"
COMMIT
```

A lock is held until `COMMIT`, so whatever the first statement of a migration locks stays locked until the last statement has finished. That matters in §6 and §8.

---

## 4. Fail Fast, Then Retry

An `ACCESS EXCLUSIVE` lock cannot be made weaker, but a migration can decide how long it is willing to wait for one. That is `lock_timeout`:

```ruby
class AddMemoToOrders < ActiveRecord::Migration[8.1]
  def up
    execute "SET LOCAL lock_timeout = '2s'"
    add_column :orders, :memo, :string
  end

  def down
    remove_column :orders, :memo
  end
end
```

With the same ten-second transaction open, the migration gave up after two seconds with `PG::LockNotAvailable: ERROR:  canceling statement due to lock timeout`, which Rails raises as `ActiveRecord::LockWaitTimeout`. Traffic waited 2.0 seconds instead of 9.3. PostgreSQL's DDL is transactional, so nothing was half applied and the column was not there afterwards.

A failed migration is a failed deploy, though. The better version uses a much shorter timeout and tries again:

```ruby
class AddMemoToOrders < ActiveRecord::Migration[8.1]
  disable_ddl_transaction!

  def up
    with_lock_retries { add_column :orders, :memo, :string }
  end

  def down
    remove_column :orders, :memo
  end

  private

  def with_lock_retries(timeout: "250ms", attempts: 10, pause: 2)
    attempts.times do |attempt|
      transaction do
        execute "SET LOCAL lock_timeout = '#{timeout}'"
        yield
      end
      return
    rescue ActiveRecord::LockWaitTimeout
      raise if attempt == attempts - 1

      say "lock not acquired within #{timeout}, retry #{attempt + 1} of #{attempts - 1} in #{pause}s"
      sleep pause
    end
  end
end
```

`disable_ddl_transaction!` turns off the transaction Rails would wrap around the whole migration, so each attempt can open one of its own and roll it back.

| | Outcome | Longest read | Longest write |
|---|---|---|---|
| No timeout | migrated after 9.3 s | 9,330 ms | 9,330 ms |
| `lock_timeout` of 2 s | failed after 2 s | 2,002 ms | 2,003 ms |
| `lock_timeout` of 250 ms, retried every 2 s | migrated on the fifth attempt, after 9.3 s | 253 ms | 253 ms |

The first and third rows finished at the same moment, as soon as the report's transaction ended. What differs is what the application went through in the meantime: one nine-second outage, or four stalls of a quarter of a second.

The timeout does not have to live in each migration. Rails passes `variables:` from `config/database.yml` to the session, and I checked that `lock_timeout: 3s` there shows up in `SHOW lock_timeout`. It can also be set on the database role. One caution: `lock_timeout` covers waiting for row locks too, so setting it on the connections the application uses changes how requests behave. I would give migrations their own setting.

The other half of the fix is the transaction that was open in the first place. PostgreSQL has `idle_in_transaction_session_timeout` to end sessions like my report. I did not test it here.

---

## 5. Indexes

```ruby
class AddIndexToOrdersCustomer < ActiveRecord::Migration[8.1]
  def change
    add_index :orders, :customer_id
  end
end
```

```ruby
class AddIndexToOrdersCustomerConcurrently < ActiveRecord::Migration[8.1]
  disable_ddl_transaction!

  def change
    add_index :orders, :customer_id, algorithm: :concurrently
  end
end
```

| | Migration | Longest read | Longest write |
|---|---|---|---|
| `add_index` | 2.19 s | 27 ms | 2,190 ms |
| `add_index`, `algorithm: :concurrently` | 3.90 s | 20 ms | 17 ms |

The plain build holds a `SHARE` lock from start to finish. Reads carry on and every write waits for the whole build. On an earlier run with 3 million rows the same build took 0.56 s and blocked writes for 571 ms, so the outage grows with the table. The concurrent build scans the table twice, took nearly twice as long, and blocked nothing.

It has a failure mode the plain build does not. A concurrent build is not transactional. If it is interrupted by a timeout, a dropped connection or a deploy that gets killed, it leaves the index behind, marked invalid. I interrupted one with a `statement_timeout` of one second and looked at `pg_index`:

```text
index_orders_on_customer_id   valid=false
```

Running the migration again fails, because the name is taken:

```text
PG::DuplicateTable: ERROR:  relation "index_orders_on_customer_id" already exists
```

The tempting fix is `if_not_exists: true`:

```ruby
add_index :orders, :customer_id, algorithm: :concurrently, if_not_exists: true
```

```text
-- add_index(:orders, :customer_id, {algorithm: :concurrently, if_not_exists: true})
   -> 0.0006s
== 20261210000020 AddIndexIfNotExists: migrated (0.0006s) =====================
```

It passes. Rails sent `CREATE INDEX CONCURRENTLY IF NOT EXISTS`, PostgreSQL found a relation with that name and skipped the statement. The migration is now recorded as done, `index_exists?(:orders, :customer_id)` returns `true`, and the index is still invalid. The planner ignores it, and the query it was added for still runs a `Parallel Seq Scan` over ten million rows.

Rails can tell the difference if asked: `connection.indexes(:orders).first.valid?` returned `false`. And one query finds every such index in a database:

```sql
SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
```

To repair it I ran `REINDEX INDEX CONCURRENTLY index_orders_on_customer_id`, which took 4.1 s. Afterwards the index was valid and the planner used it. The other recovery the PostgreSQL documentation gives is to drop the index and build it again.

---

## 6. Constraints

Making a column `NOT NULL` looks like a catalog change:

```ruby
change_column_null :orders, :status, false
```

PostgreSQL has to prove that no existing row holds a `NULL` first, and it reads the whole table to do so while holding `ACCESS EXCLUSIVE`. The alternative is two migrations:

```ruby
class AddOrderStatusCheck < ActiveRecord::Migration[8.1]
  def change
    add_check_constraint :orders, "status IS NOT NULL", name: "orders_status_not_null", validate: false
  end
end
```

```ruby
class ValidateOrderStatusCheck < ActiveRecord::Migration[8.1]
  def up
    validate_check_constraint :orders, name: "orders_status_not_null"
    change_column_null :orders, :status, false
    remove_check_constraint :orders, name: "orders_status_not_null"
  end

  def down
    change_column_null :orders, :status, true
  end
end
```

Which Rails turns into:

```sql
-- first migration
ALTER TABLE "orders" ADD CONSTRAINT orders_status_not_null CHECK (status IS NOT NULL) NOT VALID

-- second migration
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_status_not_null"
ALTER TABLE "orders" ALTER COLUMN "status" SET NOT NULL
ALTER TABLE "orders" DROP CONSTRAINT "orders_status_not_null"
```

`NOT VALID` means the constraint applies to every row written from now on, and existing rows are not checked, so adding it is instant. `VALIDATE CONSTRAINT` then reads the table under `SHARE UPDATE EXCLUSIVE`, which blocks neither reads nor writes. After that, `SET NOT NULL` has nothing left to prove. The PostgreSQL documentation says that if a valid `CHECK` constraint exists "which proves no NULL can exist, then the table scan is skipped".

A foreign key has the same shape:

```ruby
add_foreign_key :orders, :customers                    # one step

add_foreign_key :orders, :customers, validate: false   # first migration
validate_foreign_key :orders, :customers               # second migration
```

| | Migration | Longest read | Longest write |
|---|---|---|---|
| `change_column_null` | 0.75 s | 750 ms | 750 ms |
| `add_check_constraint`, `validate: false` | 2.2 ms | 19 ms | 12 ms |
| Validate, then `change_column_null` | 0.39 s | 20 ms | 12 ms |
| `add_foreign_key` | 0.97 s | 20 ms | 971 ms |
| `add_foreign_key`, `validate: false` | 1.9 ms | 22 ms | 22 ms |
| `validate_foreign_key` | 0.99 s | 18 ms | 11 ms |

The amount of work is the same in both versions. The scan has moved from under a lock that blocks traffic to under one that does not.

Three details:

- **The two steps have to be separate migrations.** Inside one migration they share a transaction, and the strong lock from the first step is held through the scan of the second (§3).
- **A one-step foreign key locks both tables.** `pg_locks` showed `SHARE ROW EXCLUSIVE` on `orders` and on `customers`. My traffic only wrote to `orders`, so the table above shows half of the damage.
- **PostgreSQL 18 changes this.** Its release notes list "Allow ALTER TABLE to set the NOT VALID attribute of NOT NULL constraints". I ran 17, where the check constraint is the way to do it.

---

## 7. Defaults and Rewrites

Three migrations that each look like one line of work:

```ruby
add_column :orders, :currency, :string, null: false, default: "EUR"

add_column :orders, :public_id, :uuid, null: false, default: -> { "gen_random_uuid()" }

change_column :orders, :quantity, :bigint
```

| | Migration | Longest read | Longest write |
|---|---|---|---|
| `add_column`, constant default | 2.2 ms | 21 ms | 21 ms |
| `add_column`, `gen_random_uuid()` default | 23.4 s | 23,370 ms | 23,370 ms |
| `change_column` to `bigint` | 19.3 s | 19,275 ms | 19,275 ms |

A constant default is stored once in the table's metadata, which PostgreSQL has done since version 11. Ten million rows gained a `NOT NULL` column with a value in two milliseconds, and no row was touched.

A volatile default has to be computed for each row, and a type change has to convert each row. In the documentation's words, both "require the entire table and its indexes to be rewritten". The rewrite happens under `ACCESS EXCLUSIVE`. A `lock_timeout` does not help here, because the lock is granted immediately and the twenty seconds are the work itself.

The safe versions are built from the other sections:

- **A volatile default:** add the column with no default, then set the default with `change_column_default`. Both took a few milliseconds under traffic, and new rows got a UUID while existing rows stayed `NULL`. Then backfill (§8), then add `NOT NULL` (§6).
- **A type change:** add a new column, write to both from the application, backfill, switch the reads, drop the old column. That is several deploys. I did not run it end to end.

---

## 8. Backfills

Three ways to fill a new `region` column on ten million rows.

The first does it in the migration that adds the column:

```ruby
class AddRegionAndBackfill < ActiveRecord::Migration[8.1]
  def up
    add_column :orders, :region, :string
    Order.update_all(region: "eu")
  end

  def down
    remove_column :orders, :region
  end
end
```

The second adds the column in one migration and runs the same `update_all` in the next. The third works in batches, outside a transaction:

```ruby
class BackfillOrderRegionInBatches < ActiveRecord::Migration[8.1]
  disable_ddl_transaction!

  def up
    Order.where(region: nil).in_batches(of: 10_000) do |batch|
      batch.update_all(region: "eu")
    end
  end

  def down
    Order.in_batches(of: 10_000) { |batch| batch.update_all(region: nil) }
  end
end
```

| | Migration | Longest read | Longest write | Heap afterwards |
|---|---|---|---|---|
| Column and `update_all` in one migration | 52.9 s | 52,877 ms | 52,877 ms | 1,853 MB |
| `update_all` in its own migration | 51.1 s | 117 ms | 50,962 ms | 1,853 MB |
| Batches of 10,000, no transaction | 62.1 s | 251 ms | 248 ms | 1,848 MB |

In the first, `add_column` takes `ACCESS EXCLUSIVE` and the transaction keeps it until the update has finished. That is a 53-second outage for the whole table, from a migration that looks tidy.

The second no longer blocks reads. The `UPDATE` still keeps a lock on every row it has changed until it commits, so a request that updates one of those rows waits for the end. Each of my four writers got stuck within moments and stayed stuck for 51 seconds.

In the third, each batch commits by itself, and a writer waits for at most one batch. It is also safe to run twice. It only selects rows where `region` is still `NULL`, and that matters, because without a transaction a failure leaves the job half done.

Two notes on the batched version:

- **The table still doubled.** The heap was 888 MB before each run. An `UPDATE` writes a new version of the row, so all three ended near 1.85 GB, and batching does not change that. A pause between batches gives autovacuum and replicas time to keep up. I did not measure a throttled run.
- **The SQL is worth a look.** Each batch selects 10,000 ids and sends them back as `WHERE id IN (...)` with 10,000 bind parameters. `in_batches(of: 10_000, use_ranges: true)` sends a range condition on `id` instead. I confirmed the SQL and did not compare the speed.

---

## 9. The Application Is Part of the Migration

Locks are half of the problem. The other half is that for the length of a deploy, old code runs against the new schema. ActiveRecord reads a table's columns once per process and keeps them.

To see what that does, I started a process that loaded `Order` and ran a few queries, changed the table underneath it from another session, and let it carry on. First, with a column dropped:

```text
drop: ALTER TABLE orders DROP COLUMN memo
  find in a transaction    ActiveRecord::PreparedStatementCacheExpired: ERROR:  cached plan must not change result type
  find                     ok
  update                   ok
  create                   ActiveRecord::StatementInvalid: PG::UndefinedColumn: ERROR:  column "memo" of relation "orders" does not exist
  create, second try       ActiveRecord::StatementInvalid: PG::UndefinedColumn: ERROR:  column "memo" of relation "orders" does not exist
```

Every insert fails until the process restarts, because Rails writes every column it knows about. With the column ignored before it was dropped, all five lines were `ok`:

```ruby
class Order < ApplicationRecord
  self.ignored_columns += ["memo"]
end
```

So removing a column takes two deploys: ship the code that ignores it, then drop it.

The result that surprised me was the one for an added column:

```text
add: ALTER TABLE orders ADD COLUMN note varchar
  find in a transaction    ActiveRecord::PreparedStatementCacheExpired: ERROR:  cached plan must not change result type
  find                     ok
  update                   ok
  create                   ok
  create, second try       ok
```

Even the safest migration in this post produces an error in a running application. Rails prepares `SELECT "orders".*`, and when the table gains a column the result of that prepared statement changes shape, which PostgreSQL rejects. Outside a transaction Rails discards the statement and retries without anyone noticing. Inside a transaction it cannot retry, because the transaction is already aborted, so it raises and then clears that connection's statement cache. The cost is one failed transaction on each database connection, right after the migration.

With `config.active_record.enumerate_columns_in_select_statements = true`, Rails names the columns instead of using `*`, and the same test passed on every line. That setting makes the dropped column worse, though. With it on and the column not ignored, every query failed, reads included, because each one now names the missing column. Ignoring the column first stops being optional.

This is easy to miss in development. On my first run all of it passed, because prepared statements were off. A new Rails app turns on `query_log_tags_enabled` in development, and Rails disables prepared statements while query log tags are on. The generated production config does not set it, so with PostgreSQL the default there is prepared statements on.

---

## 10. A Checker Helps, Up to a Point

[strong_migrations](https://github.com/ankane/strong_migrations) stops a migration that matches a known dangerous pattern and prints the safe version. I installed 3.0.0, released on 6 December 2026, and ran the migrations from this post through it.

| Migration | Result |
|---|---|
| `add_index` without `algorithm: :concurrently` | stopped |
| `change_column_null` | stopped |
| `add_foreign_key` in one step | stopped |
| `change_column` to `bigint` | stopped |
| `add_column` with a callable default | stopped, because it cannot inspect callable defaults |
| `add_column` and `update_all` in one migration | ran |
| `update_all` over ten million rows | ran |
| The concurrent index, the two-step constraints, the constant default, the batched backfill | ran |

It caught five of the seven that cost me an outage. The two backfills are a documented gap: the README says the gem "does not detect dangerous backfills", and describes the batched pattern instead.

No static check can see §2 either. Whether `add_column` is harmless depends on what else is running at that moment. The gem handles that with settings instead of checks: `StrongMigrations.lock_timeout`, and `lock_timeout_retries`, which its README marks as experimental and which does what the helper in §4 does.

I would add it to any app with a table big enough to matter. I would not read a passing run as proof that a migration is safe.

---

## 11. The Short Version

| Change | Costly way | Safer way |
|---|---|---|
| Any schema change | Wait for the lock for as long as it takes | A short `lock_timeout`, and retries |
| Add an index | `add_index` | `algorithm: :concurrently` outside a transaction, and check for invalid indexes after a failure |
| Add `NOT NULL` | `change_column_null` | A check constraint with `validate: false`, validate it, then `change_column_null` |
| Add a foreign key | `add_foreign_key` | `validate: false`, then `validate_foreign_key` in a later migration |
| Add a column with a default | A volatile default | A constant default, or add the column, set the default, then backfill |
| Change a column's type | `change_column` | A new column, written alongside the old one, backfilled, then swapped |
| Backfill | `update_all`, worst of all in the migration that added the column | Batches, outside a transaction |
| Remove a column | Drop it | `ignored_columns`, deploy, then drop it |

---

## 12. What I Didn't Measure

- **Replicas.** This was one primary with no standby. Rewrites and backfills produce write-ahead log that replicas have to replay, and I captured no replication lag.
- **Tables larger than memory.** 1.1 GB fits in the page cache of an 8 GB laptop. On a table that does not fit, the scans go to disk. I have two sizes for the index build, which is not enough to call it a curve.
- **The spread of an outage.** During a nine-second queue, every stuck request holds a database connection and a web thread. In a real application that drains the pool and slows down pages that never touch the locked table. Eight threads with their own connections cannot show that.
- **Throttled backfills.** See §8.
- **Type changes and renames done safely.** Both need several deploys with application changes in between. I described the type change and ran neither.
- **PostgreSQL 18 and 19.** I ran 17.11. The lock modes in §3 are long-standing and documented, but check them against the version you run. §6 names one difference.
- **Other databases.** MySQL's online DDL has its own rules, and none of these numbers carry over.

---

## Conclusion

The most dangerous migration I ran was the one that took a millisecond. It did no work worth measuring, and it took the table away from the application for nine seconds because of a transaction it had nothing to do with. A statement's run time tells you how long it works. The lock tells you who waits, and the queue tells you for how long.

Most of the fixes are the same move: do the slow part under a lock that does not block traffic. Build the index concurrently, validate the constraint separately, backfill outside the transaction. The rest are about waiting: give up quickly when the lock is not free, and try again.

The check I would add to a review is short. For each migration, ask which lock it takes, what it does while holding it, and what the code that is already running will do when the schema changes underneath it.

## Resources

- PostgreSQL documentation: [Explicit Locking](https://www.postgresql.org/docs/17/explicit-locking.html), with the table of lock modes and their conflicts
- PostgreSQL documentation: [ALTER TABLE](https://www.postgresql.org/docs/17/sql-altertable.html), including the notes on rewrites, `NOT VALID` and `VALIDATE CONSTRAINT`
- PostgreSQL documentation: [Building Indexes Concurrently](https://www.postgresql.org/docs/17/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)
- PostgreSQL documentation: [`lock_timeout` and `idle_in_transaction_session_timeout`](https://www.postgresql.org/docs/17/runtime-config-client.html)
- PostgreSQL 18 [release notes](https://www.postgresql.org/docs/18/release-18.html), for `NOT VALID` on `NOT NULL` constraints
- Rails Guides: [Active Record Migrations](https://guides.rubyonrails.org/active_record_migrations.html)
- Rails API: [`ignored_columns`](https://api.rubyonrails.org/classes/ActiveRecord/ModelSchema/ClassMethods.html#method-i-ignored_columns-3D)
- [strong_migrations](https://github.com/ankane/strong_migrations), whose README is also a good catalogue of unsafe migrations
