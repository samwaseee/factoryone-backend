async function write(client, {
  actorId = null,
  entityType,
  entityId,
  action,
  oldStatus = null,
  newStatus = null,
  metadata = {},
  ip = null,
}) {
  await client.query(
    `INSERT INTO audit_logs
       (actor_id, entity_type, entity_id, action, old_status, new_status, metadata, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [actorId, entityType, entityId, action, oldStatus, newStatus, JSON.stringify(metadata), ip],
  );
}

module.exports = { write };
