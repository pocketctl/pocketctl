import { test, expect } from 'vitest'
import pg from 'pg'
import { boardTiming } from './board-timing.js'

// A dedicated loopback DB only. All relations are connection-local.
const url=process.env.BOARD_TEST_PG
test.skipIf(!url)('board timing is scoped to the participant, task, team and currently allowed host',async()=>{
 const target=new URL(url!)
 if(target.hostname!=='127.0.0.1'||!(target.pathname==='/board_test'||(target.pathname==='/pocketctl_durable_ingress_test'&&target.port==='59210'))||target.search)throw Error('isolated board_test required')
 const pool=new pg.Pool({connectionString:url,max:1})
 try{
 await pool.query(`
 CREATE TEMP TABLE users(id int primary key, team_enabled boolean);
 CREATE TEMP TABLE collaboration_teams(team_id text primary key,state text);
 CREATE TEMP TABLE collaboration_team_memberships(team_id text,user_id int,state text);
 CREATE TEMP TABLE team_tasks(team_id text,task_id text,state text);
 CREATE TEMP TABLE collaboration_sessions(team_id text,team_session_id text);
 CREATE TEMP TABLE collaboration_session_participants(team_session_id text,user_id int,state text);
 CREATE TEMP TABLE team_agent_offers(team_id text,offer_id text,daemon_id text);
 CREATE TEMP TABLE collaboration_calls(call_id text primary key,team_session_id text,task_id text,offer_id text,accepted_at timestamptz,finished_at timestamptz,created_at timestamptz default now());
 INSERT INTO users VALUES (1,true),(2,true),(3,false);
 INSERT INTO collaboration_teams VALUES ('t','active'),('other','active');
 INSERT INTO collaboration_team_memberships VALUES ('t',1,'active'),('t',2,'active'),('t',3,'active'),('other',1,'active');
 INSERT INTO team_tasks VALUES ('t','A','open'),('t','B','open'),('other','C','open');
 INSERT INTO collaboration_sessions VALUES ('t','shared'),('t','private'),('other','outside');
 INSERT INTO collaboration_session_participants VALUES ('shared',1,'active'),('private',2,'active'),('outside',1,'active');
 INSERT INTO team_agent_offers VALUES ('t','agent','h'),('other','x','h');
 INSERT INTO collaboration_calls(call_id,team_session_id,task_id,offer_id,accepted_at,finished_at) VALUES
 ('a','shared','A','agent',now()-interval '3 seconds',now()),('b','shared','A','agent',null,now()),
 ('c','shared','A','agent',now(),null),('d','shared','B','agent',now(),null),
 ('e','private','A','agent',now(),null),('f','outside','A','x',now(),null);`)
 const read=(actor=1,t='t',host='h')=>boardTiming(pool,actor,t,'A',async(u,team,h)=>u===actor&&team===t&&h===host)
 const calls=await read()
 expect(calls.map(c=>c.call_id).sort()).toEqual(['a','b','c'])
 expect(calls.find(c=>c.call_id==='b')?.accepted_at).toBeNull()
 expect(calls.find(c=>c.call_id==='c')?.finished_at).toBeNull()
 const a=calls.find(c=>c.call_id==='a')!
 expect(+a.finished_at! - +a.accepted_at!).toBe(3000)
 expect(await read()).toEqual(calls)
 expect((await read(2)).map(c=>c.call_id)).toEqual(['e'])
 await expect(read(1,'other')).rejects.toThrow()
 await expect(read(1,'t','wrong')).rejects.toThrow()
 await expect(read(3)).rejects.toThrow()
 await pool.query("UPDATE collaboration_session_participants SET state='left' WHERE user_id=1")
 expect(await read()).toEqual([])
 await pool.query("UPDATE collaboration_team_memberships SET state='removed' WHERE user_id=2")
 await expect(read(2)).rejects.toThrow()
 }finally{await pool.end()}
},30000)
