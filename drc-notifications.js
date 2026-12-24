import {workflows} from './public/workflows.js';

const sendIntervalMs = 2_000;
const interruptedAfterMs = 120_000;
const maxAttempts = 5;
const reminderStartHour = '08';
const calendarDayMs = 86_400_000;
const lagosTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23'
});

function localTime(time) {
  const parts = Object.fromEntries(lagosTime.formatToParts(time).map(({type,value})=>[type,value]));
  return {day: parts.year+'-'+parts.month+'-'+parts.day, hour: parts.hour};
}

function outstandingChecks(workspace, userId, canRespond, throughDay) {
  return workspace.checks.filter(check=>canRespond(check) && !Object.hasOwn(check.responses,userId) &&
    (!throughDay || check.started <= throughDay));
}

export async function queueDailyReminders(repo, time = Date.now()) {
  const {day,hour} = localTime(time);
  const catchUp = hour < reminderStartHour;
  const dueDay = catchUp
    ? new Date(Date.parse(day + 'T00:00:00Z') - calendarDayMs).toISOString().slice(0,10)
    : day;
  const workspace = await repo.read();
  const lastRun = workspace.drcNotifications?.reminderDay;
  if ((catchUp && !lastRun) || lastRun >= dueDay) return;

  const queued = await repo.write(state => {
    const queue = state.drcNotifications ??= {jobs: [], nextSendAt: 0};
    if ((catchUp && !queue.reminderDay) || queue.reminderDay >= dueDay) return;
    state.deliveries ??= {};
    queue.reminderDay = dueDay;
    for (const job of queue.jobs) {
      if (job.reminderDay && job.reminderDay < day && job.status === 'queued') {
        setNotificationStatus(state,job,'skipped',time);
      }
    }
    queue.jobs = queue.jobs.filter(job => !job.reminderDay || job.reminderDay >= day || job.status === 'sending');
    let count = 0;
    for (const user of state.users) {
      if (user.active !== 'Yes' || !user.email) continue;
      const key = day+':'+user.id;
      if (Object.hasOwn(state.deliveries,key)) continue;
      const {canRespond} = workflows({...state, actor: user.id}, {});
      const throughDay = catchUp ? dueDay : undefined;
      if (!outstandingChecks(state,user.id,canRespond,throughDay).length) continue;
      queue.jobs.push({userId: user.id, reminderDay: day, throughDay, status: 'queued', attempts: 0});
      state.deliveries[key] = {status: 'queued', at: new Date(time).toISOString()};
      count++;
    }
    return count;
  });
  if (queued !== undefined) {
    console.info('Relationship check reminders:', dueDay, catchUp ? 'catch-up' : 'scheduled', 'queued:', queued);
  }
}

function setNotificationStatus(workspace, job, status, time, messageId) {
  job.status = status;
  job.at = time;
  if (messageId) job.messageId = messageId;
  if (job.reminderDay) {
    workspace.deliveries[job.reminderDay+':'+job.userId] = {
      status, at: new Date(time).toISOString(), ...(messageId ? {messageId} : {})
    };
  }
}

function notificationMessage(workspace, job, origin, time) {
  const user = workspace.users.find(item => item.id === job.userId);
  if (!user?.email || user.active !== 'Yes') return;
  const {canRespond, ref} = workflows({...workspace, actor: job.userId}, {});
  if (job.reminderDay) {
    if (job.reminderDay !== localTime(time).day) return;
    const checks = outstandingChecks(workspace,job.userId,canRespond,job.throughDay);
    if (!checks.length) return;
    const links = checks.map(check => ref(check) + '\n' + origin + '/#checks/' + check.id);
    return {
      to: user.email,
      subject: 'Daily reminder — outstanding relationship check responses',
      text: 'Hello ' + user.name + ',\n\nPlease review and respond to your outstanding checks:\n\n' +
        links.join('\n\n') + '\n\nRelationship Checks Team'
    };
  }

  const check = workspace.checks.find(item => item.id === job.checkId);
  if (!check || !canRespond(check) || Object.hasOwn(check.responses,job.userId)) return;
  return {
    to: user.email,
    subject: 'New domestic relationship check',
    text: 'Hello ' + user.name + ',\n\nYou have been assigned a domestic relationship check.' +
      ' Sign in to review the check and submit your response.\n\n' +
      origin + '/#checks/' + check.id + '\n\nRelationship Checks Team'
  };
}

export function queueDrcNotifications(workspace, checkId) {
  const check = workspace.checks.find(item => item.id === checkId);
  const queue = workspace.drcNotifications ??= {jobs: [], nextSendAt: 0};

  for (const {user, left} of check.roster) {
    if (!left) queue.jobs.push({checkId, userId: user, status: 'queued', attempts: 0});
  }

  return check.roster.filter(entry => !entry.left).length;
}

export async function sendNextDrcNotification(repo, send, origin, now = Date.now) {
  const queue = (await repo.read()).drcNotifications;
  const ready = queue && queue.nextSendAt <= now() && queue.jobs.some(job =>
    job.status === 'queued' || (job.status === 'sending' && job.at + interruptedAfterMs <= now()));
  if (!ready) return;

  const claimed = await repo.write(workspace => {
    const {jobs, nextSendAt} = workspace.drcNotifications;
    const time = now();
    if (nextSendAt > time || jobs.some(job => job.status === 'sending' && job.at + interruptedAfterMs > time)) return;

    for (const job of jobs) {
      if (job.status === 'sending') {
        setNotificationStatus(workspace,job,'uncertain',time);
        console.warn('Relationship check email interrupted:', job.checkId ?? job.reminderDay, job.userId);
      }
      if (job.status !== 'queued') continue;

      const message = notificationMessage(workspace,job,origin,time);
      if (!message) {
        setNotificationStatus(workspace,job,'skipped',time);
        continue;
      }

      job.attempts++;
      setNotificationStatus(workspace,job,'sending',time);
      return {...job,message};
    }
  });
  if (!claimed) return;

  let delivery;
  let failure;
  try {
    delivery = await send(claimed.message);
  } catch (error) {
    failure = error;
  }

  const throttled = failure?.status === 429 || failure?.message === 'Gateway returned HTTP 429';
  const retry = throttled && claimed.attempts < maxAttempts;
  await repo.write(workspace => {
    const queue = workspace.drcNotifications;
    const job = queue.jobs.find(item => item.checkId === claimed.checkId && item.reminderDay === claimed.reminderDay && item.userId === claimed.userId);
    if (job?.status !== 'sending' || job.attempts !== claimed.attempts) return;
    const time = now();
    setNotificationStatus(workspace,job,retry ? 'queued' : failure ? 'failed' : 'accepted',time,delivery?.messageId);
    queue.nextSendAt = time + (throttled ? 60_000 * 2 ** (claimed.attempts - 1) : sendIntervalMs);
  });
  if (failure) console.warn('Relationship check email ' + (retry ? 'rate limited' : 'failed') + ':',
    claimed.checkId ?? claimed.reminderDay, claimed.userId, failure.code || failure.cause?.code || failure.status || failure.name);
}

export function startDrcNotificationWorker(repo, send, origin) {
  if (!send) return;
  let running = false;
  let nextReminderCheck = 0;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const time = Date.now();
      if (time >= nextReminderCheck) {
        await queueDailyReminders(repo,time);
        nextReminderCheck = time + 60_000;
      }
      await sendNextDrcNotification(repo, send, origin);
    } catch (error) {
      console.error('Relationship check email queue error:', error.code || error.name);
    } finally {
      running = false;
    }
  }, sendIntervalMs);
  timer.unref();
}
