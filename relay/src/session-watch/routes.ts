import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type pg from 'pg'
import { getWatchSnapshot, setWatch, type Snapshot } from './progress.js'

type Device = {
  installation_id:string
  installation_key?:string|null
  device_token:string|null
  completion_enabled:boolean
  failure_enabled:boolean
  host_enabled:boolean
  live_enabled:boolean
  start_token:string|null
  activity_token:string|null
  registration_key:string|null
  dismissed:boolean
}
const uuid = (value:unknown):value is string => typeof value === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
const token = (value:unknown):value is string|null => value === null ||
  typeof value === 'string' && /^(?:[0-9a-f]{2}){1,256}$/i.test(value)
const key = (value:unknown):value is string => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
const digest = (value:string) => createHash('sha256').update(Buffer.from(value,'hex')).digest()

function validDevice(d:Device) {
  return uuid(d?.installation_id) &&
    (d.installation_key == null || key(d.installation_key) && (!key(d.registration_key) || d.installation_key.toLowerCase() !== d.registration_key.toLowerCase())) &&
    token(d.device_token) && token(d.start_token) && token(d.activity_token) &&
    [d.completion_enabled,d.failure_enabled,d.host_enabled,d.live_enabled,d.dismissed].every(flag => typeof flag === 'boolean') &&
    (d.live_enabled ? key(d.registration_key) : d.registration_key == null && d.start_token === null && d.activity_token === null)
}

async function replaceDevice(pool:pg.Pool, userId:number, d:Device):Promise<boolean> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const refuse = async () => { await client.query('ROLLBACK'); return false }
    let deviceId:number|null = null
    if (d.device_token) {
      await client.query('SELECT pg_advisory_xact_lock(1697551,hashtext($1))',[d.device_token.toLowerCase()])
      const device = await client.query(`SELECT id,user_id FROM devices WHERE device_token=$1
        ORDER BY last_seen_at DESC,id DESC LIMIT 1 FOR UPDATE`,[d.device_token.toLowerCase()])
      if (device.rows[0]?.user_id !== userId) return await refuse()
      deviceId = device.rows[0].id
    }
    await client.query('SELECT pg_advisory_xact_lock(1697552,hashtext($1))',[d.installation_id.toLowerCase()])
    await client.query(`DELETE FROM session_watch_installations WHERE installation_id=$1 AND NOT live_enabled
      AND device_id IS NULL`,[d.installation_id])
    const installationDigest = d.installation_key ? digest(d.installation_key) : null
    const current = (await client.query(`SELECT user_id,device_id,start_token,
        installation_digest IS NOT NULL AS protected,installation_digest=$2 AS matches
      FROM session_watch_installations WHERE installation_id=$1 FOR UPDATE`,
    [d.installation_id,installationDigest])).rows[0]
    const start = d.start_token?.toLowerCase() ?? null
    const activity = d.activity_token?.toLowerCase() ?? null
    // A logged-out phone can have no APNs token to prove continuity. The
    // per-origin secret is distinct from the locked-app registration capability.
    if (current && current.user_id !== userId) {
      const oldClient = !current.protected && start && start === current.start_token
      if (!current.matches && !oldClient) return await refuse()
      await client.query('DELETE FROM session_watch_installations WHERE installation_id=$1',[d.installation_id])
    }
    // Re-installation or an account change can preserve APNs tokens. A token
    // has exactly one destination and no capability survives such a move.
    await client.query(`WITH moved AS (
      DELETE FROM session_watch_installations WHERE
        (installation_id<>$1 OR user_id<>$2) AND (device_id=$3 OR start_token=$4 OR activity_token=$5)
        RETURNING device_id
      )
      DELETE FROM devices d USING moved m WHERE d.id=m.device_id AND d.id IS DISTINCT FROM $3`,
    [d.installation_id,userId,deviceId,start,activity])
    if (current?.device_id && current.device_id !== deviceId) {
      await client.query('DELETE FROM devices WHERE id=$1 AND user_id=$2',[current.device_id,current.user_id])
    }
    if (deviceId === null && !d.live_enabled) {
      await client.query('DELETE FROM session_watch_installations WHERE installation_id=$1 AND user_id=$2',[d.installation_id,userId])
    } else {
      await client.query(`
        INSERT INTO session_watch_installations AS i(installation_id,user_id,device_id,
          completion_enabled,failure_enabled,host_enabled,live_enabled,start_token,activity_token,registration_digest,dismissed,dirty,installation_digest)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$7,$12)
        ON CONFLICT(installation_id) DO UPDATE SET device_id=$3,
          completion_enabled=$4,failure_enabled=$5,host_enabled=$6,live_enabled=$7,start_token=$8,
          activity_token=CASE WHEN $11 OR i.dismissed THEN NULL ELSE $9 END,registration_digest=$10,
          dismissed=$7 AND ($11 OR i.dismissed),dirty=$7,
          installation_digest=COALESCE($12,i.installation_digest),
          last_state=CASE WHEN $7 THEN i.last_state END
        WHERE i.user_id=$2`,
      [d.installation_id,userId,deviceId,d.completion_enabled,d.failure_enabled,d.host_enabled,d.live_enabled,
        start,d.dismissed ? null : activity,d.registration_key ? digest(d.registration_key) : null,d.live_enabled && d.dismissed,installationDigest])
    }
    await client.query('COMMIT')
    return true
  } catch (error) {
    await client.query('ROLLBACK')
    if ((error as {code?:string}).code === '23505') return false
    throw error
  } finally { client.release() }
}

type RouteOptions = {
  pool:pg.Pool
  verifyAccessToken:(bearer:string) => Promise<{userId:number}|null|undefined>
  ready:() => boolean
  broadcast:(userId:number,payload:object) => void
}

export function registerSessionWatchRoutes(app:FastifyInstance, options:RouteOptions) {
  const { pool,verifyAccessToken,ready } = options
  const auth = async (req:FastifyRequest,reply:FastifyReply) => {
    if (!ready()) { reply.code(503).send({error:'unavailable'}); return }
    const header = req.headers.authorization
    const user = header?.startsWith('Bearer ') ? await verifyAccessToken(header.slice(7)) : null
    if (!user) { reply.code(401).send({error:'authorization required'}); return }
    return user.userId
  }
  async function snapshot(userId:number, state:Snapshot, installation?:string) {
    if (!installation) return state
    const row = (await pool.query(`SELECT dismissed FROM session_watch_installations
      WHERE installation_id=$1 AND user_id=$2 AND live_enabled`,[installation,userId])).rows[0]
    return { ...state,dismissed:!!state.activity && row?.dismissed === true }
  }

  app.get<{Querystring:{installation_id?:string}}>('/api/session-watch',async (req,reply) => {
    const userId = await auth(req,reply)
    if (!userId) return
    const id = req.query.installation_id
    if (id !== undefined && !uuid(id)) return reply.code(400).send({error:'invalid installation'})
    return snapshot(userId,await getWatchSnapshot(pool,userId),id)
  })
  app.post<{Body:{session_id:string,watched:boolean,installation_id?:string}}>('/api/session-watch',async (req,reply) => {
    const userId = await auth(req,reply)
    if (!userId) return
    const data = req.body
    if (typeof data?.session_id !== 'string' || !data.session_id.trim() || data.session_id.length > 64 ||
      data.session_id.includes('\0') || typeof data.watched !== 'boolean' ||
      data.installation_id !== undefined && !uuid(data.installation_id)) return reply.code(400).send({error:'invalid watch'})
    const result = await setWatch(pool,userId,data.session_id,data.watched)
    if (!result) return reply.code(404).send({error:'session unavailable'})
    if (result.changed) options.broadcast(userId,{type:'session_watch_changed'})
    return snapshot(userId,result.state,data.installation_id)
  })
  app.post<{Body:Device}>('/api/session-watch/device',async (req,reply) => {
    const userId = await auth(req,reply)
    if (!userId) return
    if (!validDevice(req.body)) return reply.code(400).send({error:'invalid device'})
    if (!await replaceDevice(pool,userId,req.body)) return reply.code(403).send({error:'device unavailable'})
    return {success:true}
  })

  // The locked app cannot read its account token. This write-only capability
  // binds a single installation and never returns settings or session data.
  app.post<{Body:Pick<Device,'installation_id'|'activity_token'|'registration_key'|'dismissed'> & {previous_token?:string|null}}>(
    '/api/session-watch/activity-token',async (req,reply) => {
      if (!ready()) return reply.code(503).send({error:'unavailable'})
      const data = req.body
      if (!uuid(data?.installation_id) || !key(data.registration_key) || typeof data.dismissed !== 'boolean' ||
        !token(data.activity_token) || (data.previous_token !== undefined && !token(data.previous_token))) {
        return reply.code(400).send({error:'invalid registration'})
      }
      try {
        const result = await pool.query(`UPDATE session_watch_installations SET
            activity_token=CASE WHEN dismissed OR $4 THEN NULL ELSE $3 END,
            dismissed=dismissed OR $4,dirty=true
          WHERE installation_id=$1 AND registration_digest=$2 AND live_enabled
            AND ($5::text IS NULL OR activity_token=$5)`,
        [data.installation_id,digest(data.registration_key),data.activity_token?.toLowerCase(),data.dismissed,data.previous_token?.toLowerCase()])
        if (!result.rowCount) return reply.code(403).send({error:'registration unavailable'})
      } catch (error) {
        if ((error as {code?:string}).code === '23505') return reply.code(403).send({error:'registration unavailable'})
        throw error
      }
      return {success:true}
    })
}
