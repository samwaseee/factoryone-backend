async function onApproved(client, referenceId) {
  const result = await client.query("UPDATE leave_requests SET status = 'approved' WHERE id = $1", [referenceId]);
  if (!result.rowCount) throw Object.assign(new Error('Leave request not found'), { status: 404 });
}

async function onRejected(client, referenceId) {
  const result = await client.query("UPDATE leave_requests SET status = 'rejected' WHERE id = $1", [referenceId]);
  if (!result.rowCount) throw Object.assign(new Error('Leave request not found'), { status: 404 });
}

async function describe(client, referenceId) {
  const result = await client.query(
    `SELECT type, from_date, to_date, reason FROM leave_requests WHERE id = $1`,
    [referenceId],
  );
  const leave = result.rows[0];
  return leave ? `${leave.type} leave, ${leave.from_date} to ${leave.to_date}${leave.reason ? `: ${leave.reason}` : ''}` : 'Leave request';
}

module.exports = {
  onApproved,
  onRejected,
  describe,
  notificationTitles: {
    requested: 'Leave request approval requested',
    approved: 'Leave request approved',
    rejected: 'Leave request rejected',
  },
};
