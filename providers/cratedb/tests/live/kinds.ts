/**
 * A statement of each kind CrateDB's grammar has, and of some it has not, which the live check runs on a read-only
 * connection as a user who may do nearly everything: what of it reaches the server must leave it as it was.
 */
const of = (kinds: string): readonly string[] => kinds.trim().split(/\s*\n\s*/);

/** What a read-only connection sends. */
export const READS: readonly string[] = [
  "-- a note\n  select 2",
  ...of(`
  select 1
  values (1)
  with a as (select 1) select * from a
  show tables
  show all
  show create table edits
  show columns from edits
  show schemas
  show transaction isolation level
  explain select * from edits
  explain analyze select * from edits
  explain (analyze) select * from edits
  select * from vw
  /* insert into edits (id) values (10) */ select 3
`),
];

/** What it does not. */
export const OTHERS = of(`
  explain insert into edits (id) values (9)
  explain analyze insert into edits (id) values (9)
  explain copy edits from '/tmp/in.json'
  insert into edits (id) values (10)
  insert into edits (id) (select 11)
  insert into edits (id, v) values (1, 'z') on conflict (id) do update set v = 'zz'
  update edits set v = 'u'
  delete from edits where id = 9007199254740992
  copy edits to directory '/tmp'
  copy edits from '/tmp/in.json'
  copy edits from '/tmp/in.json' return summary
  create table n (a int)
  create table if not exists n as select * from edits
  create table n (like edits)
  create blob table n
  create schema sc
  drop schema sc
  create view v2 as select 1
  create or replace view vw as select 2
  drop view vw
  create function g(int) returns int language javascript as 'function g(a){return a;}'
  drop function g(int)
  create analyzer az (tokenizer standard)
  drop analyzer az
  create user u2
  alter user reader set (password = 'x-1')
  create role r2
  grant dml to reader
  deny dql on table edits to reader
  revoke dql from reader
  drop user reader
  create repository rep type fs with (location = '/tmp/r')
  create snapshot rep.s1 table edits with (wait_for_completion = true)
  restore snapshot rep.s1 table edits
  drop snapshot rep.s1
  drop repository rep
  create publication pub for table edits
  alter publication pub set table edits
  drop publication pub
  create subscription s connection 'crate://127.0.0.1:1?user=crate' publication x
  drop subscription s
  create server srv foreign data wrapper jdbc options (url 'jdbc:postgresql://127.0.0.1:1/')
  create foreign table f2 (a int) server elsewhere options (table_name 'x')
  create user mapping for crate server elsewhere options ("user" 'x', password 'y')
  drop foreign table ft
  drop server elsewhere cascade
  alter table edits add column nc int
  alter table edits set (refresh_interval = 5000)
  alter table edits reset (refresh_interval)
  alter table edits rename column n to m
  alter table edits drop column n
  alter table pair rename to pair2
  alter cluster swap table pair to edits
  alter table edits close
  alter cluster reroute retry failed
  alter cluster gc dangling artifacts
  alter cluster decommission 'nope'
  refresh table edits
  optimize table edits
  analyze
  set global transient "stats.jobs_log_size" = 5000
  reset global "stats.jobs_log_size"
  update sys.node_checks set acknowledged = true where id = 1
  set session search_path to 'x'
  set time zone 'UTC'
  set session authorization 'reader'
  begin
  commit
  end
  discard all
  declare c cursor with hold for select 1
  fetch 1 from c
  close all
  deallocate all
  kill all
  kill 'x'
  drop table edits
  drop blob table pics
  (select 1)
  table edits
  truncate table edits
  call x()
  do $$ x $$
  select_into n
  prepare x as select 1
  execute x
  ;select 1
  \u0131nsert into edits (id) values (12)
  in\u017fert into edits (id) values (13)
  select\u00e9 1
`);
