import assert from 'node:assert/strict';
import {test} from 'node:test';
import {queueDailyReminders,sendNextDrcNotification} from '../drc-notifications.js';

test('recovers the most recent missed run before 8 a.m. in Lagos without sending twice',async()=>{
  const ids=['brian','disabled','today'];
  const users=ids.map(id=>({
    id,name:id,email:id+'@example.invalid',active:id==='disabled'?'No':'Yes',
    role:'Staff',drcRole:'Respondent',ircRole:'No access'
  }));
  const checks=[
    {id:'previous',mode:'DRC',started:'2026-12-19',roster:[{user:'brian'},{user:'disabled'}],responses:{}},
    {id:'today',mode:'DRC',started:'2026-12-24',roster:[{user:'today'}],responses:{}}
  ];
  const state={users,checks,deliveries:{},drcNotifications:{reminderDay:'2026-12-19',jobs:[],nextSendAt:0}};
  const repo={read:async()=>structuredClone(state),write:async operation=>operation(state)};
  let time=Date.parse('2026-12-24T03:33:00Z');
  const sent=[];
  const send=async message=>{sent.push(message);return {messageId:'test-receipt'};};
  const dispatch=()=>sendNextDrcNotification(repo,send,'https://example.invalid',()=>time);

  await queueDailyReminders(repo,time);
  await queueDailyReminders(repo,time);
  assert.equal(state.drcNotifications.reminderDay,'2026-12-23');
  assert.deepEqual(state.drcNotifications.jobs.map(job=>job.userId),['brian']);
  assert.equal(state.deliveries['2026-12-24:brian'].status,'queued');

  time=Date.parse('2026-12-24T07:00:00Z');
  await queueDailyReminders(repo,time);
  assert.equal(state.drcNotifications.reminderDay,'2026-12-24');
  assert.deepEqual(state.drcNotifications.jobs.map(job=>job.userId),['brian','today']);
  await dispatch();
  time+=2_000;
  await dispatch();
  await queueDailyReminders(repo,time);
  assert.deepEqual(sent.map(message=>message.to),['brian@example.invalid','today@example.invalid']);
  assert.match(sent[0].text,/#checks\/previous/);
  assert.equal(state.deliveries['2026-12-24:brian'].status,'accepted');
});

test('a first run still waits until 8 a.m. in Lagos',async()=>{
  const repo={read:async()=>({}),write:async()=>assert.fail('First run must wait until 8 a.m.')};
  await queueDailyReminders(repo,Date.parse('2026-12-24T06:59:59Z'));
});
