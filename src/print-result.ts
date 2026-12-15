export function describePrintResult(job: string, reply: {
  ok: boolean;
  result?: unknown;
  route?: unknown;
  error?: unknown;
}): { message: string; failed: boolean } {
  if (reply.result === -26) {
    return { failed: true, message: "Bambu rejected the print because the software is not signed (−26). No alternate route was attempted. Use Bambu Studio to send this job." };
  }
  if (reply.ok && reply.result === 0) {
    const route = reply.route === "cloud" ? "cloud" : "local upload with cloud record";
    return { failed: false, message: `Print job '${job}' submitted via ${route}; the printer has not confirmed it started. Check get_status or Bambu Handy before sending again.` };
  }
  const code = typeof reply.result === "number" ? ` (code ${reply.result})` : "";
  const reason = reply.error === "bambu_agent 'print' timed out" ? " The agent timed out waiting for a reply." : "";
  return { failed: true, message: `Print submission was not confirmed${code}.${reason} Check the printer or Bambu Handy before retrying; do not assume the job did not start.` };
}
