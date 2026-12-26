---
layout: post
title: "Race Conditions in Rails: Lost Updates, Deadlocks and Write Skew, Measured"
author: Hamza Gedikkaya
categories:
  - PostgreSQL
  - Concurrency
description: "Three race conditions in a Rails and PostgreSQL app, reproduced with real threads: lost updates, deadlocks and write skew, and what each fix costs."
cover:
  motif: grid
  palette: ember
  label: "Race <em>×</em> 16"
tags:
  - Ruby on Rails
  - PostgreSQL
  - ActiveRecord
  - Concurrency
  - Transactions
---

Most Rails code that moves a number from one place to another is written as if it were the only code running. It reads a balance, checks it, writes a new one. In a test it is correct. Under two requests at once it can be wrong in ways that raise no exception and fail no validation.

I wanted numbers instead of warnings, so I built the smallest app that can go wrong, hit it with 16 threads, and counted. This post reproduces three different races (a lost update, a deadlock and a write skew), shows the fixes that work, and measures what each one costs. The schema is a toy I wrote for this post: accounts and transfers, the textbook example.

Everything ran on Ruby 4.0.10, Rails 8.1.4.1 and PostgreSQL 17.11 on an M1 laptop, with PostgreSQL's default isolation level, `READ COMMITTED`.

---

## Table of Contents

1. [The Setup](#1-the-setup)
2. [Race One: The Lost Update](#2-race-one-the-lost-update)
3. [Five Fixes That Work](#3-five-fixes-that-work)
4. [What Each Fix Costs](#4-what-each-fix-costs)
5. [Race Two: The Deadlock](#5-race-two-the-deadlock)
6. [Race Three: Write Skew](#6-race-three-write-skew)
7. [A Test That Catches It](#7-a-test-that-catches-it)
8. [Choosing](#8-choosing)
9. [What I Didn't Measure](#9-what-i-didnt-measure)

---

## 1. The Setup

One table to start with:

```ruby
create_table :accounts do |t|
  t.string :name, null: false
  t.bigint :balance_cents, null: false, default: 0
  t.integer :lock_version, null: false, default: 0
  t.timestamps
end
```

And a harness that starts a number of threads, holds them behind a latch so they begin together, and tallies what each call did:

```ruby
# lib/hammer.rb
module Hammer
  Result = Struct.new(:outcomes, :seconds) do
    def [](key) = outcomes[key]
    def per_second = (outcomes.except(:retries).values.sum / seconds).round
  end

  module_function

  def count(key)
    Thread.current[:hammer][key] += 1
  end

  def run(threads:, times:)
    gate = Concurrent::CountDownLatch.new(1)

    workers = Array.new(threads) do |index|
      Thread.new do
        tally = Thread.current[:hammer] = Hash.new(0)
        ActiveRecord::Base.connection_pool.with_connection do
          gate.wait
          times.times do
            yield index
            tally[:ok] += 1
          rescue Withdraw::InsufficientFunds
            tally[:refused] += 1
          rescue ActiveRecord::ActiveRecordError => e
            tally[e.class.name.demodulize.to_sym] += 1
          end
        end
        tally
      end
    end

    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    gate.count_down
    tallies = workers.map(&:value)
    seconds = Process.clock_gettime(Process::CLOCK_MONOTONIC) - started

    Result.new(tallies.each_with_object(Hash.new(0)) { |tally, sum| tally.each { |key, n| sum[key] += n } }, seconds)
  end
end
```

Each thread gets its own database connection, which is what makes this a fair stand-in for 16 Puma threads or 16 Sidekiq jobs. One caveat I'll repeat at the end: all 16 threads live in one Ruby process, so the throughput numbers say as much about the client as about the database. The correctness numbers don't have that problem.

---

## 2. Race One: The Lost Update

This is the withdrawal most of us would write first:

```ruby
# app/services/withdraw.rb
def naive(id, amount)
  account = Account.find(id)
  raise InsufficientFunds if account.balance_cents < amount

  account.update!(balance_cents: account.balance_cents - amount)
end
```

The experiment: an account holding 100,000 cents, and 16 threads that each try to withdraw 100 cents 250 times. That is 4,000 attempts against money for exactly 1,000. A correct implementation lets 1,000 through, refuses 3,000, and ends at zero.

| Strategy | Succeeded | Refused | Final balance | Paid out but never deducted |
|---|---:|---:|---:|---:|
| Naive | **4,000** | 0 | 60,800 | **360,800** |
| Naive, inside a transaction | **4,000** | 0 | 70,700 | **370,700** |

Every single attempt succeeded. The account paid out 400,000 cents and its balance says it still has 60,800.

What happened is the oldest interleaving there is:

```text
Thread A                             Thread B
SELECT balance        -> 1000
                                     SELECT balance        -> 1000
UPDATE SET balance = 900
                                     UPDATE SET balance = 900    <- A's withdrawal is gone
```

Both threads decided in Ruby, from a value that was already stale when they wrote. Three things about this result are worth more than the result itself.

**A transaction does not help.** The second row of the table is the same code inside `Account.transaction`. Under `READ COMMITTED` a transaction makes your writes atomic. It does not stop someone else from changing a row between your `SELECT` and your `UPDATE`.

**A `CHECK (balance_cents >= 0)` constraint would not have fired.** Each thread only wrote after seeing enough money, so every value written was zero or more. The balance never went negative. It was just wrong.

**Nothing raised.** No exception, no failed validation, no log line. The only evidence is a balance that disagrees with the sum of what was paid out, which you find weeks later, if you reconcile.

---

## 3. Five Fixes That Work

There are four techniques below, five counting both isolation levels. All five let exactly 1,000 withdrawals through, refused 3,000 and ended at zero.

### Pessimistic lock

```ruby
def pessimistic(id, amount)
  Account.transaction do
    account = Account.lock.find(id) # SELECT ... FOR UPDATE
    raise InsufficientFunds if account.balance_cents < amount

    account.update!(balance_cents: account.balance_cents - amount)
  end
end
```

```sql
BEGIN
SELECT "accounts".* FROM "accounts" WHERE "accounts"."id" = 389 LIMIT 1 FOR UPDATE
UPDATE "accounts" SET "balance_cents" = 900, "updated_at" = '...' WHERE "accounts"."id" = 389
COMMIT
```

The second thread's `SELECT ... FOR UPDATE` waits until the first commits, then reads the new balance. `account.with_lock { ... }` does the same for a record you already hold: it opens a transaction and reloads the row with a lock. The lock lives exactly as long as the transaction, so a `lock` outside a transaction protects nothing.

### Optimistic lock

```ruby
def optimistic(id, amount)
  account = VersionedAccount.find(id)
  raise InsufficientFunds if account.balance_cents < amount

  account.update!(balance_cents: account.balance_cents - amount)
rescue ActiveRecord::StaleObjectError
  Hammer.count(:retries)
  retry
end
```

```sql
UPDATE "accounts" SET "balance_cents" = 800, "updated_at" = '...', "lock_version" = 1
WHERE "accounts"."id" = 389 AND "accounts"."lock_version" = 0
```

Nobody waits. Each writer says "only if the row is still at the version I read", and whoever loses gets `ActiveRecord::StaleObjectError` and starts over. ActiveRecord turns this on by itself for any model whose table has a `lock_version` column, which is why the other strategies here use a model with `self.lock_optimistically = false`. The retry is your job; without it the loser's request simply fails.

### Atomic UPDATE

```ruby
def atomic(id, amount)
  updated = Account.where(id:).where("balance_cents >= ?", amount)
                   .update_all(["balance_cents = balance_cents - ?", amount])
  raise InsufficientFunds if updated.zero?
end
```

```sql
UPDATE "accounts" SET balance_cents = balance_cents - 100
WHERE "accounts"."id" = 389 AND (balance_cents >= 100)
```

The check and the arithmetic happen inside one statement, so there is no gap to race in. If a concurrent update holds the row, PostgreSQL waits and then re-evaluates the `WHERE` against the new version of the row. The number of affected rows tells you whether the money was there. The price: `update_all` skips validations, callbacks and `updated_at`.

### A stricter isolation level, with retries

```ruby
def isolated(id, amount, level)
  Account.transaction(isolation: level) { naive(id, amount) }
rescue ActiveRecord::SerializationFailure
  Hammer.count(:retries)
  retry
end
```

This is the naive code, untouched, run under `:repeatable_read` or `:serializable`. PostgreSQL notices that the row changed after the transaction's snapshot and aborts the second writer with a serialization failure. Again the retry is yours, and it replays the whole block: anything in it that isn't a database write (an HTTP call, an enqueued job) happens again too.

---

## 4. What Each Fix Costs

Same 16 threads and 4,000 withdrawals, with a balance large enough that every withdrawal succeeds. First all threads on one account, then each thread on its own. Median of three runs:

| Strategy | One hot account | 16 separate accounts | Retries on the hot account |
|---|---:|---:|---:|
| Naive (wrong) | 3,192/s | 3,441/s | 0 |
| Pessimistic lock | 2,516/s | 2,964/s | 0 |
| Optimistic lock | 325/s | 3,281/s | 33,010 |
| Atomic UPDATE | 12,425/s | 11,950/s | 0 |
| Repeatable read + retry | 335/s | 3,451/s | 30,425 |
| Serializable + retry | 342/s | 3,368/s | 30,045 |

Three things stand out.

**The atomic update is the fastest thing on the table, including the wrong code.** It is one statement where everything else is a `SELECT` plus a `BEGIN`/`UPDATE`/`COMMIT`, with no model to instantiate.

**Anything built on retries collapses on a hot row.** The optimistic version needed 33,010 retries to land 4,000 withdrawals, and throughput fell by a factor of ten. With 16 writers on one row, 15 of them lose every round. On separate accounts the same code is as fast as the naive version and never retries.

**The pessimistic lock barely notices contention.** Writers queue instead of redoing work. It costs about 15% against the naive code when there is nothing to contend for.

So "optimistic or pessimistic?" is a question about the workload. If two writers on the same row are rare (a user editing their own profile), optimistic locking is free. If they are the normal case (a shared counter, a merchant's balance), it is the worst choice here.

---

## 5. Race Two: The Deadlock

A transfer touches two rows. The obvious pessimistic version locks them in the order the arguments arrive:

```ruby
# app/services/transfer.rb
def in_argument_order(from_id, to_id, amount)
  Account.transaction do
    from = Account.lock.find(from_id)
    to   = Account.lock.find(to_id)
    move(from, to, amount)
  end
end
```

Two accounts, eight threads, 100 transfers each. Half the threads send from A to B and the other half from B to A:

| Lock order | Completed | Deadlocked | Time |
|---|---:|---:|---:|
| Sender first, then receiver | 108 | **692** | **336.6 s** |
| Lowest id first | 800 | 0 | 0.5 s |

One thread holds A and wants B; another holds B and wants A. PostgreSQL waits `deadlock_timeout` (one second by default) before it even looks for a cycle, then kills one of the transactions:

```text
PG::TRDeadlockDetected: ERROR:  deadlock detected
DETAIL:  Process 77208 waits for AccessExclusiveLock on tuple (1,101) of relation 16646 of database 16630; blocked by process 77209.
Process 77209 waits for ShareLock on transaction 485216; blocked by process 77207.
Process 77207 waits for ShareLock on transaction 485215; blocked by process 77208.
```

The good news is in a column I left out of the table: the two balances still added up to the same total afterwards. A deadlock is loud. The victim rolls back completely and Rails raises `ActiveRecord::Deadlocked`. It costs you availability, never correctness.

The fix is to make every transaction take its locks in the same order:

```ruby
def in_id_order(from_id, to_id, amount)
  Account.transaction do
    accounts = Account.where(id: [from_id, to_id]).order(:id).lock.index_by(&:id)
    move(accounts.fetch(from_id), accounts.fetch(to_id), amount)
  end
end
```

Same work, no deadlocks, and 600 times faster, because nobody sits out a one-second timeout. You can also rescue `ActiveRecord::Deadlocked` and retry, and for lock orders you don't control (a callback three gems deep) you may have to. Where you do control the order, fix the order.

---

## 6. Race Three: Write Skew

Now a design that looks safer. No mutable balance at all, just an append-only ledger, where the balance is the sum of the entries:

```ruby
create_table :entries do |t|
  t.references :account, null: false, foreign_key: true
  t.bigint :amount_cents, null: false
  t.datetime :created_at, null: false
end
```

```ruby
# app/services/ledger_withdraw.rb
def check_then_insert(account_id, amount, isolation: nil)
  Entry.transaction(isolation:) { debit(account_id, amount) }
end

def debit(account_id, amount)
  raise Withdraw::InsufficientFunds if Entry.where(account_id:).sum(:amount_cents) < amount

  Entry.create!(account_id:, amount_cents: -amount)
end
```

Nothing is ever updated, so there is nothing to lose. Same experiment as before: enough money for 1,000 withdrawals, 4,000 attempts.

| Strategy | Succeeded | Final balance | Retries | Time |
|---|---:|---:|---:|---:|
| Read committed (default) | 1,008 to 1,011 | **-800 to -1,100** | 0 | 1.0 s |
| Repeatable read | 1,008 | **-800** | 0 | 1.0 s |
| Serializable + retry | 1,000 | 0 | 10,737 to 13,844 | 6.1 to 7.3 s |
| Account row lock | 1,000 | 0 | 0 | 1.7 s |
| Advisory lock | 1,000 | 0 | 0 | 1.4 s |

The ledger went negative in every run of the first two rows. This is **write skew**: two transactions each read the same set of rows, each decide from that read, and each insert a row the other never sees. No row is written twice, so there is nothing for a row lock or a version column to catch.

`REPEATABLE READ` not helping surprises people. In PostgreSQL that level is snapshot isolation: each transaction sees a consistent snapshot, and two transactions with consistent snapshots can still make decisions that are wrong together. Only `SERIALIZABLE` tracks what each transaction *read*, and aborts one when the combination could not have happened one after the other. It is correct here, at the cost of more than ten thousand retries.

The cheaper fixes add something to lock. Either use the account row as a mutex, even though you never change it:

```ruby
def account_row_lock(account_id, amount)
  Entry.transaction do
    Account.lock.find(account_id)
    debit(account_id, amount)
  end
end
```

or take a lock that isn't attached to a row at all:

```ruby
def advisory_lock(account_id, amount)
  Entry.transaction do
    Entry.connection.execute(Entry.sanitize_sql(["SELECT pg_advisory_xact_lock(?, ?)", ADVISORY_NAMESPACE, account_id]))
    debit(account_id, amount)
  end
end
```

`pg_advisory_xact_lock` is released when the transaction ends. The first argument is a number I picked to namespace this lock; advisory locks are global to the database, so two features that both lock "42" would block each other. Both approaches work only if every code path that writes entries takes the same lock, which is the kind of rule that holds until someone adds a rake task.

---

## 7. A Test That Catches It

A race you fixed once comes back the day someone refactors the method. A regression test is cheap:

```ruby
# test/withdraw_race_test.rb
require "test_helper"

class WithdrawRaceTest < ActiveSupport::TestCase
  # The threads use their own database connections. Inside the usual per-test
  # transaction they would not see the account at all.
  self.use_transactional_tests = false

  teardown { Account.delete_all }

  test "concurrent withdrawals never pay out more than the balance" do
    account = Account.create!(name: "race", balance_cents: 1_000)
    strategy = ENV.fetch("STRATEGY", "atomic")

    result = Hammer.run(threads: 8, times: 25) { Withdraw.public_send(strategy, account.id, 100) }

    assert_equal 10, result[:ok]
    assert_equal 0, account.reload.balance_cents
  end
end
```

It passes for the atomic, pessimistic and optimistic versions. Pointed at the naive one, it failed 20 times out of 20:

```text
Expected: 10
  Actual: 90
```

A test like this can only show that a race exists, never that none does. With 200 attempts on a ten-withdrawal budget, though, it would take real luck for broken code to pass.

---

## 8. Choosing

| Situation | Reach for |
|---|---|
| A counter or balance changed by a simple rule | Atomic `UPDATE` with the rule in the `WHERE` |
| Read, run business logic, then write, on rows that are often contended | Pessimistic lock (`lock` / `with_lock`) |
| Read, then write, on rows that are rarely contended | Optimistic lock with a bounded retry |
| Several rows locked in one transaction | Pessimistic locks taken in a fixed order |
| A decision based on a set of rows, followed by an insert | A parent row or advisory lock as a mutex, or `SERIALIZABLE` with retries |
| Anything at all | A `CHECK` constraint as a backstop |

On that last line: the constraint didn't catch the lost update in §2, and I'd still add it. When I tried to take 5,000 cents out of an account holding less with an unguarded `balance_cents = balance_cents - 5000`, PostgreSQL refused and Rails raised `ActiveRecord::CheckViolation`. It protects against the bug you haven't written yet.

---

## 9. What I Didn't Measure

- **One client process.** All threads ran in one Ruby process under the GVL, talking to PostgreSQL over a local socket. The absolute throughput figures are therefore a ceiling of the client, and the differences between strategies are what to read.
- **Network latency.** With a real network between the app and the database, a pessimistic lock is held for at least two extra round trips. Its cost relative to the atomic update will be higher than here.
- **Longer transactions.** Each transaction here is two statements. Real ones do more while holding the lock, and lock time is what the queue behind you pays.
- **Retried requests.** Everything above is about two *different* requests colliding. The same request arriving twice, after a timeout or a double click, is a different problem with a different fix: an idempotency key and a unique index.
- **Other databases.** MySQL's default isolation level and locking behave differently. These results are PostgreSQL's.

---

## Conclusion

The naive code let 4,000 withdrawals through where 1,000 were possible, raised nothing, and would have passed any test that runs one request at a time. Wrapping it in a transaction changed nothing. Rewriting it as one guarded `UPDATE` fixed it and made it four times faster.

The other two races are quieter in the code and stranger in the result: a transfer that is correct and 600 times slower than it should be, and an append-only ledger that goes negative without ever updating a row. Neither is exotic. Each took a few dozen lines to reproduce.

If you only take one habit from this: when code reads a value, decides, and writes, ask what happens if the value changes between the read and the write. Then write the test that makes it change.

## Resources

- PostgreSQL documentation: [Transaction Isolation](https://www.postgresql.org/docs/17/transaction-iso.html) and [Explicit Locking](https://www.postgresql.org/docs/17/explicit-locking.html), including advisory locks and deadlocks
- Rails API: [`ActiveRecord::Locking::Pessimistic`](https://api.rubyonrails.org/classes/ActiveRecord/Locking/Pessimistic.html) and [`ActiveRecord::Locking::Optimistic`](https://api.rubyonrails.org/classes/ActiveRecord/Locking/Optimistic.html)
- Rails API: [transaction isolation levels](https://api.rubyonrails.org/classes/ActiveRecord/ConnectionAdapters/DatabaseStatements.html#method-i-transaction)
- Martin Kleppmann, *Designing Data-Intensive Applications*, chapter 7, for lost updates, write skew and snapshot isolation in depth
