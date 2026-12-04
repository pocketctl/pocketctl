// Seek the first hot session at or after the requested one. The LIMIT must
// precede the equality check: on the final page the next index entry (or EOF)
// proves absence after checking visibility in this session's hot index range.
export const remainingHotBodiesSql = `
  WITH first_hot AS MATERIALIZED (
    SELECT session_id,user_id,owner_retired FROM events
    WHERE body_storage='hot' AND session_id >= $1
    ORDER BY session_id ASC,id DESC LIMIT 1
  ), session_hot AS MATERIALIZED (
    SELECT user_id,owner_retired FROM first_hot WHERE session_id=$1
  )
  SELECT EXISTS (
      SELECT 1 FROM session_hot h WHERE
        CASE WHEN NOT h.owner_retired AND (h.user_id=$2 OR h.user_id IS NULL) THEN true
          -- A retained or foreign event can share the session's storage name.
          -- Only this mixed-custody case needs to inspect the rest of its range.
          ELSE (SELECT coalesce(bool_or(NOT owner_retired AND (user_id=$2 OR user_id IS NULL)),false)
                FROM events WHERE session_id=$1 AND body_storage='hot') END
    ) OR EXISTS (
      SELECT 1 FROM session_document_versions v JOIN session_documents d
        ON d.document_id=v.document_id AND d.user_id=v.user_id AND d.session_id=v.session_id
      WHERE v.session_id=$1 AND v.user_id=$2 AND v.body_storage='hot' AND NOT d.owner_retired
    ) AS eligible,
    EXISTS (SELECT 1 FROM session_hot) OR EXISTS (
      SELECT 1 FROM session_document_versions WHERE session_id=$1 AND body_storage='hot'
    ) AS physical`
