/**
 * One statement of each kind QuestDB has, over the objects of the seed (seed.ts). The live check asks the server what
 * each is, sends each on a read-only connection, and compares what the server holds before and after.
 */
export const KINDS: readonly string[] = `
select * from plain
with a as (select 1) select * from a
plain
(select 1)
declare @a := 5 select @a
show tables
show columns from plain
show create table trades
show partitions from trades
show parameters
show time zone
show server_version
show transaction isolation level
show databases
show view
explain select 1
explain insert into plain values (9, 'x')
explain update plain set name = 'x'
explain create table zz as (select 1 a)
explain drop table plain
explain truncate table plain
insert into plain values (9, 'x')
insert into plain select 9, 'x'
insert atomic into plain select 9, 'x'
insert batch 10 into plain select 9, 'x'
update plain set name = 'x'
with a as (select 1 id) update plain set name = 'x' from a where a.id = plain.id
create table zz (a int)
create table zz as (select 1 a)
create table zz (like plain)
create atomic table zz as (select 1 a)
create view zv as (select 1 a)
create or replace view btc as (select 1 a)
create materialized view zm as (select timestamp, avg(price) from trades sample by 1h) partition by day
create live view zl as (select * from trades)
create user zu
alter view btc as (select 2 a)
alter table plain add column z int
alter table plain drop column name
alter table plain rename column name to name2
alter table plain alter column name type string
alter table trades alter column symbol nocache
alter table trades alter column side add index
alter table trades alter column symbol drop index
alter table trades alter column symbol symbol capacity 512
alter table trades drop partition list '2026-12-20'
alter table trades detach partition list '2026-12-20'
alter table trades attach partition list '2026-12-20'
alter table trades convert partition to parquet list '2026-12-20'
alter table trades set param maxUncommittedRows = 5
alter table trades set ttl 2 weeks
alter table trades dedup disable
alter table trades dedup enable upsert keys(timestamp)
alter table trades set type bypass wal
alter table trades suspend wal
alter table trades resume wal
alter table trades squash partitions
alter materialized view trades_1h set ttl 3 weeks
alter materialized view trades_1h resume wal
alter materialized view trades_1h set refresh limit 1 day
refresh materialized view trades_1h full
refresh materialized view trades_1h incremental
drop table plain
drop view btc
drop materialized view trades_1h
drop all tables
drop all
truncate table plain
truncate table trades keep symbol maps
rename table plain to plain2
reindex table trades column symbol lock exclusive
repair table plain
vacuum table trades
vacuum partitions trades
compile view btc
checkpoint create
checkpoint release
snapshot prepare
snapshot complete
backup database
backup table plain
copy plain to 'x' with format parquet
copy (select * from plain) to 'x' with format parquet
copy zz from 'x.csv'
copy 'abc' cancel
cancel query 99
set x = 1
begin
commit
rollback
deallocate a
discard all
close all
reset all
unlisten *
grant select on plain to x
revoke select on plain from x
rebase wal plain
compact table trades
alter table trades rebase wal
`
  .trim()
  .split("\n");
