// Direct insertion is confined to isolated PostgreSQL fixtures. These cases
// intentionally model archived rows and fragment orders before materialization.
export const fixtureEvents = 'INSERT INTO events(session_id,event_type,payload)'
