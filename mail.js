import {workflows} from './public/workflows.js';

const gatewayUrl = 'http://127.0.0.1:2525/api/email/send';
const requestTimeoutMs = 15_000;

export function mailer() {
  return async ({to, subject, text}) => {
    try {
      const response = await fetch(gatewayUrl, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          to: Array.isArray(to) ? to : [to],
          // from: 'no_reply@publications.grantthornton.com.ng',
          subject,
          text
        }),
        signal: AbortSignal.timeout(requestTimeoutMs),
        redirect: 'error'
      });

      if (!response.ok) {
        throw new Error('Gateway returned HTTP ' + response.status);
      }

      const result = await response.json();
      if (result?.success !== true || !result.messageId) {
        throw new Error('Gateway did not confirm delivery acceptance');
      }

      return {messageId: result.messageId};
    } catch (error) {
      console.error(
        'Airo email gateway delivery failed:',
        error.name,
        error.cause?.code || (error.name === 'Error' ? error.message : '')
      );
      throw error;
    }
  };
}

export async function runReminders(repo, send, origin, {dryRun = false} = {}) {
  const state = await repo.read();
  const {today} = workflows(state, {});
  const day = today();
  const results = {sent: 0, failed: 0, eligible: 0};

  for (const {id} of state.users) {
    const draft = workspace => {
      const user = workspace.users.find(user => user.id === id);
      const {canRespond, ref, client} = workflows({...workspace, actor: id}, {});
      const checks = workspace.checks.filter(
        check => canRespond(check) && !Object.hasOwn(check.responses, id)
      );

      if (!user || !checks.length) return null;

      return {
        to: user.email,
        subject: 'Daily reminder — outstanding relationship check responses',
        text: 'Hello ' + user.name + ',\n\nPlease complete your outstanding relationship checks:\n\n' +
          checks.map(check => ref(check) + ' · ' + client(check).name + '\n' +
            origin + '/#checks/' + check.id).join('\n\n') +
          '\n\nRelationship Checks Team'
      };
    };

    if (!draft(state)) continue;
    results.eligible++;
    if (dryRun) continue;

    const key = day + ':' + id;
    const message = await repo.write(workspace => {
      if (workspace.deliveries[key]) return null;
      const message = draft(workspace);
      if (message) {
        workspace.deliveries[key] = {status: 'sending', at: new Date().toISOString()};
      }
      return message;
    });

    if (!message) continue;

    let status = 'sent';
    try {
      await send(message);
    } catch {
      status = 'failed';
    }

    await repo.write(workspace => {
      workspace.deliveries[key] = {status, at: new Date().toISOString()};
    });
    results[status]++;
  }

  return results;
}