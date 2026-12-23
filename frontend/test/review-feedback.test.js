import test from 'node:test';
import assert from 'node:assert/strict';
import {createReviewFeedbackController} from '../src/reviews/feedback.js';
import {createFileInstructionController} from '../src/sessions/file-instructions.js';

function fixture(overrides = {}, options = {}) {
  let documentRef;
  let timeoutID = 0;const timeouts = new Map();
  class Node {
    constructor(tag, cls = '', text = '') {Object.assign(this,{tag,className:cls,textContent:text,children:[],value:'',dataset:{},listeners:new Map(),hidden:false});}
    set innerHTML(value) {this.children = [];}
    append(...nodes) {this.children.push(...nodes);}
    appendChild(node) {this.children.push(node);return node;}
    setAttribute() {}
    addEventListener(type, fn) {this.listeners.set(type,fn);}
    click() {return this.listeners.get('click')?.({target:this});}
    focus() {if (this.disabled) return; documentRef.activeElement=this;}
    querySelectorAll(selector) {const nodes=this.children.flatMap(node=>[node,...node.querySelectorAll('*')]);return nodes.filter(node=>selector.split(',').some(value=>{const s=value.trim();return s==='*'||s.startsWith('#')&&node.id===s.slice(1)||s.startsWith('.')&&node.className.split(' ').includes(s.slice(1))||node.tag===s;}));}
    querySelector(selector) {return this.querySelectorAll(selector)[0];}
  }
  documentRef={body:new Node('body')};
  const workspaceRoot=new Node('main'),saved=[],copied=[],opened=[],focused=[],statuses=[];
  let report={id:'report-1',body:'original audit',hash:'abcdef123456'},fileTasks=[];
  const backend={
    GetReviewFeedbackView:async id=>({review:{id,parentId:'codex:parent',parentName:'A',dir:'project'},report,reportPath:'project/.theone/reviews/'+id+'/report.md',fileTasks:[...fileTasks],canSendFile:false,capabilityNote:'no native receipt'}),
    CaptureReviewReport:async()=>report,
    SaveReviewFeedbackFile:async req=>{saved.push(req);return {path:'project/.theone/reviews/'+req.reviewId+'/report.md',hash:'hash-1',size:14};},
    ...overrides,
  };
  const controller=createReviewFeedbackController({
    state:options.state,backend,documentRef,workspaceRoot,el:(...args)=>new Node(...args),
    setStatus:(...args)=>statuses.push(args),
    writeClipboard:options.writeClipboard ?? (async text=>{copied.push(text);return true;}),
    onOpenParent:options.onOpenParent ?? (async (parent, openOpts)=>opened.push({parent, openOpts, id: parent.id})),
    onFocusParent:id=>focused.push(id),
    onFileFeedback:options.onFileFeedback,
    onReportSeen:options.onReportSeen,
    classifyAgent:options.classifyAgent,
    setTimeoutFn:(callback,delay)=>{timeouts.set(++timeoutID,{callback,delay});return timeoutID;},clearTimeoutFn:id=>timeouts.delete(id),
  });
  return {controller,backend,documentRef,workspaceRoot,saved,copied,opened,focused,statuses,q:s=>documentRef.body.querySelector(s),hasTimer:()=>timeouts.size>0,timerDelay:()=>timeouts.values().next().value?.delay,fireTimer:()=>{const [id,timer]=timeouts.entries().next().value;timeouts.delete(id);return timer.callback();},setReport:value=>{report=value;},setFileTasks:value=>{fileTasks=value;}};
}

test('feedback receipt polling follows custom file mode and explicit built-in overrides', async () => {
  for (const [provider, mode, expected] of [['custom', 'terminal_guarded', true], ['antigravity', 'rpc', false]]) {
    const state = {agentProviders: new Map([[provider, {fileSendMode: mode}]])};
    const f = fixture({GetReviewFeedbackView: async () => ({
      review: {id: 'review', parentId: provider + ':parent', parentProvider: provider},
      report: {id: 'report', body: 'pinned', hash: 'hash'}, fileTasks: [{id: 'task', stage: 'submitted'}], canSendFile: true,
    })}, {state});
    await f.controller.open({reviewId: 'review'});assert.equal(f.hasTimer(), expected);f.controller.stop();
  }
});

test('feedback pins the reviewed version, preserves optional opinions during delivery updates and prepares one file feedback', async()=>{
  const f=fixture();await f.controller.open({reviewId:'review'});
  assert.equal(f.saved.length,0);assert.equal(f.workspaceRoot.inert,true);
  f.q('#review-feedback-body').value='user approved subset';
  f.setReport({id:'report-2',body:'later output',hash:'99999999'});
  await f.controller.observeDeliveryChanged({kind:'review_feedback',reviewId:'review'});
  assert.equal(f.q('#review-feedback-body').value,'user approved subset');
  await f.q('#review-feedback-send').click();
  assert.deepEqual(f.saved,[{reviewId:'review',reportId:'report-1',body:'user approved subset',instruction:''}]);
  assert.equal(f.opened.length,0,'submit must not reopen a closed native session');
  assert.equal(f.copied.length,1);
  assert.match(f.copied[0],/project\/\.theone\/reviews\/review\/report\.md/);
  await f.q('#review-feedback-refresh').click();
  assert.equal(f.q('#review-feedback-body').value,'user approved subset');
  assert.equal(f.q('#review-report-preview').textContent,'later output');
  await f.q('#review-feedback-parent').click();assert.equal(f.opened[0].id,'codex:parent','explicit parent button remains available');
  f.controller.close();assert.equal(f.workspaceRoot.inert,false);assert.equal(f.hasTimer(),false);
});

test('duplicate confirm does not start a second in-flight request and unknown file receipts offer no retry', async()=>{
  let finish;
  const f=fixture({SaveReviewFeedbackFile:request=>{f.saved.push(request);return new Promise(resolve=>{finish=resolve;});}});
  await f.controller.open({reviewId:'review'});
  const first=f.q('#review-feedback-send').click();await f.q('#review-feedback-send').click();
  assert.equal(f.saved.length,1);
  finish({path:'project/report.md',hash:'h1',size:10});await first;
  f.setFileTasks([{id:'delivery',stage:'unknown',message:'do not retry',path:'project/report.md'}]);
  await f.controller.observeDeliveryChanged({kind:'review_feedback',reviewId:'review'});
  const row=f.q('.review-feedback-record');assert.equal(row.children[0].textContent,'结果未知');assert.equal(row.children.length,2);
  f.controller.stop();
});

test('manual sender saves feedback file and copies instruction without opening or writing to a native terminal, degrading gracefully if clipboard fails', async()=>{
  const f=fixture({},{writeClipboard:async()=>{throw Error('clipboard busy');}});
  await f.controller.open({reviewId:'review'});
  assert.equal(f.q('#review-feedback-send').textContent,'复制报告回传指令');
  f.q('#review-feedback-body').value='请核对要点';
  f.q('#review-feedback-body').listeners.get('input')?.();
  assert.equal(f.q('#review-feedback-send').textContent,'保存并复制回传指令');
  await f.q('#review-feedback-send').click();
  assert.equal(f.saved.length,1);assert.equal(f.opened.length,0);assert.equal(f.focused.length,0);
  assert.equal(f.statuses.at(-1)[1],'warn');
  assert.match(f.statuses.at(-1)[0],/反馈文件已保存/);
  f.controller.stop();
});

test('a closed panel ignores late data and does not restart its timer', async()=>{
  let finish;
  const f=fixture({GetReviewFeedbackView:()=>new Promise(resolve=>{finish=resolve;})});
  const opening=f.controller.open({reviewId:'old'});f.controller.close();
  finish({review:{parentName:'old'},report:null,fileTasks:[],canSendFile:false});await opening;
  assert.equal(f.q('#review-feedback-overlay').hidden,true);assert.equal(f.workspaceRoot.inert,false);assert.equal(f.hasTimer(),false);
});

test('capture pins its returned version even when another capture changed the server current report', async()=>{
  const f=fixture({CaptureReviewReport:async()=>({id:'v1',body:'captured v1',hash:'11111111'})});
  await f.controller.open({reviewId:'review'});f.setReport({id:'v2',body:'other capture',hash:'22222222'});
  await f.q('#review-feedback-refresh').click();assert.equal(f.q('#review-feedback-body').value,'');assert.equal(f.q('#review-report-preview').textContent,'captured v1');
  await f.q('#review-feedback-send').click();assert.equal(f.saved[0].reportId,'v1');f.controller.stop();
});

test('file feedback saves optional opinions separately and hands off to file instruction confirmation',async()=>{
  const saved=[],handoff=[];
  const f=fixture({GetReviewFeedbackView:async()=>({review:{id:'review',parentId:'antigravity:parent',parentName:'A',dir:'project'},report:{id:'v1',body:'report',hash:'12345678'},reportPath:'project/.theone/reviews/review/report.md',fileTasks:[],canSendFile:true}),SaveReviewFeedbackFile:async req=>{saved.push(req);return{path:'project/.theone/reviews/review/feedback-hash.md',hash:'hash',size:10};}}, {onFileFeedback:async value=>handoff.push(value)});
  await f.controller.open({reviewId:'review'});f.q('#review-feedback-body').value='只核对第一个问题，暂不修改代码';
  await f.q('#review-feedback-send').click();
  assert.deepEqual(saved,[{reviewId:'review',reportId:'v1',body:'只核对第一个问题，暂不修改代码',instruction:''}]);
  assert.equal(handoff.length,1);assert.equal(handoff[0].session.id,'antigravity:parent');assert.equal(handoff[0].file.hash,'hash');
  assert.equal(f.q('#review-feedback-overlay').hidden,true);assert.equal(f.hasTimer(),false);
});

test('file feedback defaults to empty optional opinions and sends the original report without special requirements',async()=>{
  const saved=[],handoff=[];
  const f=fixture({GetReviewFeedbackView:async()=>({review:{id:'review',parentId:'antigravity:parent',parentName:'A',dir:'project'},report:{id:'v1',body:'original audit',hash:'12345678'},reportPath:'project/report.md',fileTasks:[],canSendFile:true}),SaveReviewFeedbackFile:async req=>{saved.push(req);return{path:'project/report.md',hash:'report-hash',size:14};}}, {onFileFeedback:async value=>handoff.push(value)});
  await f.controller.open({reviewId:'review'});
  assert.equal(f.q('#review-feedback-body').value,'');
  assert.equal(f.q('#review-report-preview').textContent,'original audit');
  assert.equal(f.q('#review-feedback-send').disabled,false);
  await f.q('#review-feedback-send').click();
  assert.deepEqual(saved,[{reviewId:'review',reportId:'v1',body:'',instruction:''}]);
  assert.equal(handoff[0].file.path,'project/report.md');
  assert.equal(handoff[0].instruction,'核对这份审核报告，并在当前会话反馈核对结果。');
  f.controller.stop();
});

test('a pending status update keeps the opinion field focused and lets the user prepare the pinned report', async () => {
  const saved = [], handoff = [];
  const f = fixture({
    SaveReviewFeedbackFile: async request => {
      saved.push(request);
      return {path: 'project/report.md', hash: 'report-hash'};
    },
  }, {onFileFeedback: async value => handoff.push(value)});
  const original = f.backend.GetReviewFeedbackView;
  f.backend.GetReviewFeedbackView = async id => ({...await original(id), canSendFile: true});
  await f.controller.open({reviewId: 'review'});
  const body = f.q('#review-feedback-body');
  const send = f.q('#review-feedback-send');
  assert.equal(f.documentRef.activeElement, body);
  body.value = '请核对本轮修复';
  const pending = Promise.withResolvers();
  f.backend.GetReviewFeedbackView = () => pending.promise;
  const polling = f.controller.observeDeliveryChanged({kind:'review_feedback',reviewId:'review'});
  f.setReport({id: 'report-2', body: 'new version', hash: '87654321'});
  try {
    assert.equal(body.disabled, false);
    assert.equal(f.documentRef.activeElement, body);
    assert.equal(send.disabled, false);
    await send.click();
  } finally {
    pending.resolve({...await original('review'), canSendFile: true});
    await polling;
  }
  assert.deepEqual(saved, [{reviewId: 'review', reportId: 'report-1', body: '请核对本轮修复', instruction: ''}]);
  assert.equal(handoff.length, 1);
});

test('status refreshes keep the report-version error visible until the user reloads the report', async () => {
  const f = fixture({
    SaveReviewFeedbackFile: async () => {throw Error('审核报告文件已变化，请点击“读取最新报告”后再回传');},
  }, {onFileFeedback: () => assert.fail('the stale report must not reach confirmation')});
  const original = f.backend.GetReviewFeedbackView;
  f.backend.GetReviewFeedbackView = async id => ({...await original(id), canSendFile: true});
  await f.controller.open({reviewId: 'review'});
  await f.q('#review-feedback-send').click();
  const message = f.q('.review-feedback-dialog').children.find(node => node.textContent.includes('审核报告文件已变化'));
  assert.ok(message);
  await f.controller.observeDeliveryChanged({kind:'review_feedback',reviewId:'review'});
  assert.match(message.textContent, /请点击“读取最新报告”后再回传/);
  await f.q('#review-feedback-refresh').click();
  assert.match(message.textContent, /留空只回传审核报告/);
  f.controller.stop();
});

test('feedback without unresolved AG file receipts has no timer and refreshes only matching delivery events', async () => {
  const f = fixture();let reads = 0;const original = f.backend.GetReviewFeedbackView;
  f.backend.GetReviewFeedbackView = async id => {reads++;return {...await original(id), fileTasks: [{id: 'codex-pending', stage: 'submitted'}]};};
  await f.controller.open({reviewId: 'review'});assert.equal(f.hasTimer(), false);
  f.q('#review-feedback-body').value = '保留我的意见';f.setReport({id: 'new-report', body: 'new', hash: 'new-hash'});
  await f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'other'});
  await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'other'});assert.equal(reads, 1);
  await f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'codex:parent'});
  assert.equal(reads, 3);assert.equal(f.q('#review-feedback-body').value, '保留我的意见');
  assert.equal(f.q('#review-report-preview').textContent, 'original audit');assert.equal(f.hasTimer(), false);f.controller.stop();
});

test('delivery events during initial load and capture coalesce without replacing the pinned version or draft', async () => {
  const f = fixture();const original = f.backend.GetReviewFeedbackView;let finishInitial, finishCapture, reads = 0;
  f.backend.GetReviewFeedbackView = id => {reads++;return reads === 1 ? new Promise(resolve => {finishInitial = resolve;}) : original(id);};
  const opening = f.controller.open({reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  finishInitial(await original('review'));await opening;assert.equal(reads, 2);
  f.q('#review-feedback-body').value = 'capture时也保留';
  f.backend.CaptureReviewReport = () => new Promise(resolve => {finishCapture = resolve;});
  const capture = f.q('#review-feedback-refresh').click();
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  assert.equal(reads, 2);finishCapture({id: 'captured', body: 'captured version', hash: 'capture-hash'});await capture;
  assert.equal(reads, 4);assert.equal(f.q('#review-report-preview').textContent, 'captured version');
  assert.equal(f.q('#review-feedback-body').value, 'capture时也保留');f.controller.stop();
});

test('AG submitted feedback receipts use one-shot backoff and stop as soon as all are terminal', async () => {
  let stage = 'submitted', reads = 0;
  const f = fixture({GetReviewFeedbackView: async () => {reads++;return {
    review: {id: 'review', parentId: 'antigravity:parent', parentProvider: 'antigravity', parentName: 'Parent'},
    report: {id: 'report', body: 'pinned', hash: 'report-hash'}, fileTasks: [{id: 'task', stage}], canSendFile: true};}});
  await f.controller.open({reviewId: 'review'});assert.equal(f.timerDelay(), 1500);
  await f.fireTimer();assert.equal(f.timerDelay(), 3000);await f.fireTimer();assert.equal(f.timerDelay(), 6000);
  stage = 'accepted';await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'antigravity:parent'});
  assert.equal(f.hasTimer(), false);assert.equal(reads, 4);
  stage = 'submitted';await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'antigravity:parent'});
  assert.equal(f.timerDelay(), 1500);f.controller.close();assert.equal(f.hasTimer(), false);
  await f.controller.open({reviewId: 'review'});assert.equal(f.timerDelay(), 1500);f.controller.stop();assert.equal(f.hasTimer(), false);
});

test('feedback file events during initial lookup are matched after the parent becomes known', async () => {
  let finish, reads = 0;
  const result = stage => ({review: {id: 'review', parentId: 'antigravity:parent', parentName: 'Parent'},
    report: {id: 'report', body: 'pinned', hash: 'report-hash'}, fileTasks: [{id: 'task', stage}], canSendFile: true});
  const f = fixture({GetReviewFeedbackView: () => ++reads === 1 ? new Promise(resolve => {finish = resolve;}) : Promise.resolve(result('accepted'))});
  const opening = f.controller.open({reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'unrelated'});
  f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'antigravity:parent'});
  finish(result('submitted'));await opening;
  assert.equal(reads, 2);assert.equal(f.hasTimer(), false);assert.equal(f.q('.review-feedback-record').children[0].textContent, '已接收');f.controller.stop();
});

test('feedback close and reopen discard old delivery work and do not arm an old AG receipt timer', async () => {
  let finish;const original = {review: {id: 'old', parentId: 'antigravity:old'},
    report: {id: 'old', body: 'old report', hash: 'old-hash'}, fileTasks: [{id: 'old', stage: 'submitted'}], canSendFile: true};
  const f = fixture({GetReviewFeedbackView: id => id === 'old' ? new Promise(resolve => {finish = resolve;})
    : Promise.resolve({review: {id, parentId: 'codex:new'}, report: {id: 'new', body: 'new report', hash: 'new-hash'}, fileTasks: [], canSendFile: true})});
  const old = f.controller.open({reviewId: 'old'});f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'old'});
  f.controller.close();await f.controller.open({reviewId: 'new'});finish(original);await old;
  assert.equal(f.q('#review-report-preview').textContent, 'new report');assert.equal(f.hasTimer(), false);f.controller.stop();
});

test('missing initial report shows friendly empty message when auto-capture fails and disables footer close while busy', async () => {
  let finishSend;
  const f = fixture({
    GetReviewFeedbackView: async () => ({
      review: {id: 'review', parentId: 'codex:parent', parentName: 'A', dir: 'project'},
      report: null, fileTasks: [], canSendFile: true,
    }),
    CaptureReviewReport: async () => { throw Error('no report output yet'); },
  });
  await f.controller.open({reviewId: 'review'});
  const status = f.q('.review-feedback-dialog').children.find(node => node.textContent.includes('尚无已保存的报告'));
  assert.ok(status, 'auto-capture error on initial empty report must show friendly message');
  f.controller.stop();

  const f2 = fixture({
    SaveReviewFeedbackFile: () => new Promise(resolve => { finishSend = resolve; }),
  });
  await f2.controller.open({reviewId: 'review'});
  const footerCancel = f2.q('.review-footer').children[0];
  assert.equal(footerCancel.disabled, false);
  const sending = f2.q('#review-feedback-send').click();
  assert.equal(footerCancel.disabled, true);
  finishSend({path: 'project/report.md', hash: 'h1', size: 10});
  await sending;
  assert.equal(footerCancel.disabled, false);
  f2.controller.stop();
});

test('non-empty auto-capture errors surface exact backend error and reopening clears stale meta on load failure', async () => {
  const f = fixture({
    GetReviewFeedbackView: async () => ({
      review: {id: 'review', parentId: 'codex:parent', parentName: 'A', dir: 'project'},
      report: null, fileTasks: [], canSendFile: true,
    }),
    CaptureReviewReport: async () => { throw Error('报告必须是普通 UTF-8 文件，且最多64 KiB'); },
  });
  await f.controller.open({reviewId: 'review'});
  const status1 = f.q('.review-feedback-dialog').children.find(node => node.className === 'review-note');
  assert.match(status1.textContent, /报告必须是普通 UTF-8 文件，且最多64 KiB/);
  assert.doesNotMatch(status1.textContent, /尚无已保存的报告/);
  f.controller.stop();

  const f2 = fixture({
    GetReviewFeedbackView: async (id) => {
      if (id === 'first') {
        return {
          review: {id: 'first', parentId: 'codex:first', parentName: '旧目标', dir: 'project-old'},
          report: {id: 'rep-1', body: '旧报告', hash: 'h1'}, fileTasks: [], canSendFile: true,
        };
      }
      throw Error('读取第二份审核失败');
    },
  });
  await f2.controller.open({reviewId: 'first'});
  assert.match(f2.q('.review-parent').textContent, /旧目标/);
  f2.controller.close();
  await f2.controller.open({reviewId: 'second'});
  const status2 = f2.q('.review-feedback-dialog').children.find(node => node.className === 'review-note');
  assert.equal(f2.q('.review-parent').textContent, '', 'stale meta text must clear when reopening fails');
  assert.equal(f2.q('.review-parent').title, '', 'stale meta title must clear when reopening fails');
  assert.match(status2.textContent, /读取第二份审核失败/);
  f2.controller.stop();
});

test('Codex rpc feedback sends directly in one step, focuses parent, and keeps draft open on failure or cancel', async () => {
  const prepared = [], sent = [];
  let sendOutcome = { id: 'task-1', stage: 'accepted', message: 'Codex 已接收审核报告' };
  const state = {
    terminals: new Map([['codex:parent', { exited: false }]]),
    closedTokens: new Set(),
    realToNew: new Map(),
    newToReal: new Map(),
    pendingNew: [],
    agentProviders: new Map([['codex', { fileSendMode: 'rpc' }]]),
    unreadReviewReports: new Map([['review', 'rep-1']]),
    handledReviewReports: new Set(),
  };
  const seen = [];
  const f = fixture({
    GetReviewFeedbackView: async id => ({
      review: { id, parentId: 'codex:parent', parentName: 'Codex 主会话', parentProvider: 'codex', dir: 'project' },
      report: { id: 'rep-1', body: 'audit report', hash: 'abcdef123456' },
      reportPath: 'project/.theone/reviews/' + id + '/report.md',
      fileTasks: [],
      canSendFile: true,
    }),
    PrepareFileInstruction: async req => { prepared.push(req); return { id: 'task-' + prepared.length, stage: 'prepared' }; },
    SendFileInstruction: async (id, ready) => { sent.push({ id, ready }); return sendOutcome; },
  }, {
    state,
    onFileFeedback: () => assert.fail('Codex direct RPC send must not open a second confirmation dialog'),
    onReportSeen: id => seen.push(id),
    classifyAgent: () => 'open',
  });

  await f.controller.open({ reviewId: 'review' });
  assert.deepEqual(seen, ['review']);
  assert.equal(state.unreadReviewReports.has('review'), false);
  assert.equal(state.handledReviewReports.has('rep-1'), true);
  assert.equal(f.q('#review-parent-status').hidden, false);
  assert.equal(f.q('#review-parent-status').dataset.status, 'open');
  assert.equal(f.q('#review-feedback-parent').textContent, '切换到原会话');
  assert.equal(f.q('#review-feedback-send').textContent, '回传审核报告');

  // Canceled send keeps modal open and preserves typed opinions.
  sendOutcome = { id: 'task-1', stage: 'canceled', message: '原会话正忙，请稍后重试' };
  f.q('#review-feedback-body').value = '先核对第一条';
  f.q('#review-feedback-body').listeners.get('input')();
  assert.equal(f.q('#review-feedback-send').textContent, '回传报告与意见');
  await f.q('#review-feedback-send').click();
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].reviewId, undefined, 'feedback tasks must not set continuation reviewId');
  assert.equal(sent[0].ready, false);
  assert.equal(f.q('#review-feedback-overlay').hidden, false);
  assert.equal(f.q('#review-feedback-body').value, '先核对第一条');
  assert.equal(f.focused.length, 0);

  // Accepted send via Ctrl+Enter closes modal and focuses parent session.
  sendOutcome = { id: 'task-2', stage: 'accepted', message: 'Codex 已接收审核报告' };
  const imeEvt = { key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, isComposing: true, preventDefault() { this.prevented = true; }, stopPropagation() {} };
  f.q('#review-feedback-body').listeners.get('keydown')(imeEvt);
  assert.equal(imeEvt.prevented, undefined);
  assert.equal(sent.length, 1);

  const submitEvt = { key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
  f.q('#review-feedback-body').listeners.get('keydown')(submitEvt);
  await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();
  assert.equal(submitEvt.prevented, true);
  assert.equal(sent.length, 2);
  assert.equal(f.q('#review-feedback-overlay').hidden, true);
  assert.deepEqual(f.focused, ['codex:parent']);
  assert.equal(f.statuses.at(-1)[1], 'ok');
});

test('closed parent opens in background without losing opinion draft and AG handoff supports back-to-draft', async () => {
  const state = {
    terminals: new Map(),
    closedTokens: new Set(),
    realToNew: new Map(),
    newToReal: new Map(),
    pendingNew: [],
    agentProviders: new Map([['antigravity', { fileSendMode: 'terminal_guarded' }]]),
  };
  const handoffs = [];
  const f = fixture({
    GetReviewFeedbackView: async id => ({
      review: { id, parentId: 'antigravity:parent', parentName: 'AG 主会话', parentProvider: 'antigravity', dir: 'project' },
      report: { id: 'rep-1', body: 'audit report', hash: 'abcdef123456' },
      reportPath: 'project/.theone/reviews/' + id + '/report.md',
      fileTasks: [],
      canSendFile: true,
    }),
  }, {
    state,
    onOpenParent: async (parent, openOpts) => {
      f.opened.push({ parent, openOpts });
      state.terminals.set(parent.id, { exited: false });
      return true;
    },
    onFileFeedback: async value => { handoffs.push(value); },
    classifyAgent: () => 'open',
  });

  await f.controller.open({ reviewId: 'review' });
  assert.equal(f.q('#review-parent-status').dataset.status, 'closed');
  assert.equal(f.q('#review-feedback-parent').textContent, '打开原会话');
  f.q('#review-feedback-body').value = '保留我写的意见';

  // Opening a closed parent runs in background and keeps the modal open with the draft intact.
  await f.q('#review-feedback-parent').click();
  assert.deepEqual(f.opened[0].openOpts, { show: false, focus: false });
  assert.equal(f.q('#review-feedback-overlay').hidden, false);
  assert.equal(f.q('#review-feedback-body').value, '保留我写的意见');
  assert.equal(f.q('#review-parent-status').dataset.status, 'open');
  assert.equal(f.q('#review-feedback-parent').textContent, '切换到原会话');

  // New report event while modal is open notifies user without replacing draft or pinned report.
  await f.controller.observeDeliveryChanged({ kind: 'review_report', reviewId: 'review', reportId: 'report-new' });
  const msgNode = f.q('.review-feedback-dialog').children.find(node => node.className === 'review-note');
  assert.match(msgNode.textContent, /检测到新版审核报告/);
  assert.equal(f.q('#review-feedback-body').value, '保留我写的意见');

  // AG handoff exposes onDismiss: returning restores modal and opinion draft; final close dismisses cleanly.
  await f.q('#review-feedback-send').click();
  assert.equal(handoffs.length, 1);
  assert.equal(typeof handoffs[0].onDismiss, 'function');
  assert.equal(f.q('#review-feedback-overlay').hidden, true);
  handoffs[0].onDismiss(true);
  assert.equal(f.q('#review-feedback-overlay').hidden, false);
  assert.equal(f.q('#review-feedback-body').value, '保留我写的意见');
  assert.equal(f.documentRef.activeElement, f.q('#review-feedback-body'));
  await f.q('#review-feedback-send').click();
  handoffs[1].onDismiss(false);
  assert.equal(f.q('#review-feedback-overlay').hidden, true);
  assert.equal(f.workspaceRoot.inert, false);
});

test('background parent restore unlocks modal even when delivery events arrive mid-restore and ignores retired restores', async () => {
  for (const [label, eventPayload, outcome] of [
    ['review_report + success', { kind: 'review_report', reviewId: 'review', reportId: 'rep-2' }, () => Promise.resolve(true)],
    ['review_feedback + false', { kind: 'review_feedback', reviewId: 'review' }, () => Promise.resolve(false)],
    ['review_feedback_sent + success', { kind: 'review_feedback_sent', reviewId: 'review', reportId: 'rep-1', taskId: 'task-1', source: 'reviewer' }, () => Promise.resolve(true)],
    ['file_instruction + throw', { kind: 'file_instruction', targetId: 'antigravity:parent' }, () => Promise.reject(new Error('restore boom'))],
  ]) {
    const state = {
      terminals: new Map(),
      closedTokens: new Set(),
      realToNew: new Map(),
      newToReal: new Map(),
      pendingNew: [],
      agentProviders: new Map([['antigravity', { fileSendMode: 'terminal_guarded' }]]),
    };
    let finishOpen;
    const f = fixture({
      GetReviewFeedbackView: async id => ({
        review: { id, parentId: 'antigravity:parent', parentName: 'AG', parentProvider: 'antigravity', dir: 'project' },
        report: { id: 'rep-1', body: 'audit', hash: 'abcdef12' },
        reportPath: 'project/report.md',
        fileTasks: [],
        canSendFile: true,
      }),
    }, {
      state,
      onOpenParent: () => new Promise((resolve, reject) => {
        finishOpen = () => outcome().then(resolve, reject);
      }),
    });
    await f.controller.open({ reviewId: 'review' });
    f.q('#review-feedback-body').value = '草稿-' + label;
    const restoring = f.q('#review-feedback-parent').click();
    assert.equal(f.q('#review-feedback-parent').textContent, '正在打开原会话…');
    await f.controller.observeDeliveryChanged(eventPayload);
    finishOpen();
    await restoring;
    assert.equal(f.q('#review-feedback-body').value, '草稿-' + label, label);
    assert.equal(f.q('#review-feedback-send').disabled, false, label);
    f.controller.close();
    assert.equal(f.q('#review-feedback-overlay').hidden, true, label);
    assert.equal(f.workspaceRoot.inert, false, label);
  }

  // Retired restore resolving after stop + reopen cannot clear openingParent of the new dialog.
  const state = {
    terminals: new Map(), closedTokens: new Set(), realToNew: new Map(), newToReal: new Map(), pendingNew: [],
    agentProviders: new Map([['antigravity', { fileSendMode: 'terminal_guarded' }]]),
  };
  let resolveOld, resolveNew;
  let openCalls = 0;
  const f = fixture({
    GetReviewFeedbackView: async id => ({
      review: { id, parentId: 'antigravity:parent', parentName: 'AG', parentProvider: 'antigravity', dir: 'project' },
      report: { id: 'rep-1', body: 'audit', hash: 'abcdef12' },
      reportPath: 'project/report.md',
      fileTasks: [],
      canSendFile: true,
    }),
  }, {
    state,
    onOpenParent: () => new Promise(resolve => { if (++openCalls === 1) resolveOld = resolve; else resolveNew = resolve; }),
  });
  await f.controller.open({ reviewId: 'old' });
  const firstRestore = f.q('#review-feedback-parent').click();
  f.controller.stop();
  await f.controller.open({ reviewId: 'new' });
  const secondRestore = f.q('#review-feedback-parent').click();
  resolveOld(true);
  await firstRestore;
  assert.equal(f.q('#review-feedback-parent').textContent, '正在打开原会话…', 'old restore must not unlock new panel');
  resolveNew(true);
  await secondRestore;
  assert.equal(f.q('#review-feedback-send').disabled, false);
  f.controller.close();
  assert.equal(f.workspaceRoot.inert, false);
});

test('held Ctrl+Enter repeat never triggers AG confirmation send without an independent user action', async () => {
  const prepared = [], sent = [];
  const state = {
    terminals: new Map([['antigravity:parent', { exited: false }]]),
    closedTokens: new Set(), realToNew: new Map(), newToReal: new Map(), pendingNew: [],
    agentProviders: new Map([['antigravity', { name: 'Antigravity', shortName: 'AG', fileSendMode: 'terminal_guarded' }]]),
  };
  let documentRef;
  class Node {
    constructor(tag, cls = '', text = '') {Object.assign(this,{tag,className:cls,textContent:text,children:[],value:'',dataset:{},listeners:new Map(),hidden:false,disabled:false});}
    set innerHTML(_v) {this.children = [];}
    append(...nodes) {this.children.push(...nodes);}
    appendChild(node) {this.children.push(node);return node;}
    setAttribute() {}
    addEventListener(type, fn) {this.listeners.set(type,fn);}
    click() {return this.listeners.get('click')?.({target:this});}
    focus() {if (this.disabled) return; documentRef.activeElement=this;}
    querySelectorAll(selector) {const nodes=this.children.flatMap(node=>[node,...node.querySelectorAll('*')]);return nodes.filter(node=>selector.split(',').some(value=>{const s=value.trim();return s==='*'||s.startsWith('#')&&node.id===s.slice(1)||s.startsWith('.')&&node.className.split(' ').includes(s.slice(1))||node.tag===s;}));}
    querySelector(selector) {return this.querySelectorAll(selector)[0];}
  }
  documentRef = { body: new Node('body') };
  const workspaceRoot = new Node('main');
  const el = (...args) => new Node(...args);
  const backend = {
    GetReviewFeedbackView: async () => ({
      review: { id: 'rev', parentId: 'antigravity:parent', parentName: 'AG', parentProvider: 'antigravity', dir: 'project' },
      report: { id: 'rep-1', body: 'audit', hash: 'abcdef12' },
      reportPath: 'project/report.md',
      fileTasks: [],
      canSendFile: true,
    }),
    SaveReviewFeedbackFile: async () => ({ path: 'project/report.md', hash: 'h1', size: 10 }),
    ListFileInstructions: async () => [],
    PrepareFileInstruction: async req => { prepared.push(req); return { id: 'made-' + prepared.length, stage: 'prepared' }; },
    SendFileInstruction: async (id, ready) => { sent.push({ id, ready }); return { id, stage: 'submitted', message: '已写入' }; },
  };
  const fileCtrl = createFileInstructionController({
    state, backend, documentRef, el, workspaceRoot, setStatus() {}, onFocusTarget() {},
    setTimeoutFn: () => 1, clearTimeoutFn() {},
  });
  const fbCtrl = createReviewFeedbackController({
    state, backend, documentRef, el, workspaceRoot, setStatus() {},
    onFileFeedback: ({ session, file, instruction, message, onDismiss }) =>
      fileCtrl.open(session, { file, instruction, message, lockFile: true, onDismiss }),
    setTimeoutFn: () => 1, clearTimeoutFn() {},
  });

  await fbCtrl.open({ reviewId: 'rev' });
  const body = documentRef.body.querySelector('#review-feedback-body');
  body.listeners.get('keydown')({ key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, repeat: false, preventDefault() {}, stopPropagation() {} });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(documentRef.body.querySelector('#file-instruction-overlay').hidden, false);
  assert.equal(documentRef.activeElement, documentRef.body.querySelector('#file-instruction-send'));
  assert.equal(prepared.length, 0);
  assert.equal(sent.length, 0);

  // Key-repeat events while user is still holding Ctrl+Enter must never confirm AG send.
  const confirmDialog = documentRef.body.querySelector('#file-instruction-overlay').children[0];
  const repeatChord = { key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, repeat: true, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  confirmDialog.listeners.get('keydown')(repeatChord);
  assert.equal(repeatChord.prevented, true);
  assert.equal(prepared.length, 0);
  assert.equal(sent.length, 0);

  // Independent fresh Ctrl+Enter after release does confirm AG send once.
  confirmDialog.listeners.get('keydown')({ key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, repeat: false, preventDefault() {}, stopPropagation() {} });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(prepared.length, 1);
  assert.deepEqual(sent, [{ id: 'made-1', ready: true }]);
  fbCtrl.stop();fileCtrl.stop();
});

test('Codex direct RPC locks panel on unknown result or post-prepare error while still allowing retry after prepare error or cancel', async () => {
  const makeState = () => ({
    terminals: new Map([['codex:parent', { exited: false }]]),
    closedTokens: new Set(), realToNew: new Map(), newToReal: new Map(), pendingNew: [],
    agentProviders: new Map([['codex', { fileSendMode: 'rpc' }]]),
  });

  // 1. Unknown stage locks send button so clicking again cannot create a second task ID.
  const prep1 = [], sent1 = [];
  const f1 = fixture({
    GetReviewFeedbackView: async id => ({
      review: { id, parentId: 'codex:parent', parentName: 'Codex', parentProvider: 'codex', dir: 'project' },
      report: { id: 'rep-1', body: 'audit', hash: 'abcdef12' },
      reportPath: 'project/report.md',
      fileTasks: [],
      canSendFile: true,
    }),
    PrepareFileInstruction: async req => { prep1.push(req); return { id: 'task-' + prep1.length, stage: 'prepared' }; },
    SendFileInstruction: async (id, ready) => { sent1.push({ id, ready }); return { id, stage: 'unknown', message: '发送结果未知' }; },
  }, { state: makeState() });
  await f1.controller.open({ reviewId: 'rev' });
  f1.q('#review-feedback-body').value = '保留我的意见';
  await f1.q('#review-feedback-send').click();
  assert.equal(f1.q('#review-feedback-send').disabled, true);
  assert.equal(f1.q('#review-feedback-body').value, '保留我的意见');
  await f1.q('#review-feedback-send').click();
  assert.equal(prep1.length, 1);
  assert.equal(sent1.length, 1);
  f1.controller.stop();

  // 2. Post-prepare transport error (response lost) also locks send button.
  const prep2 = [], sent2 = [];
  const f2 = fixture({
    GetReviewFeedbackView: async id => ({
      review: { id, parentId: 'codex:parent', parentName: 'Codex', parentProvider: 'codex', dir: 'project' },
      report: { id: 'rep-1', body: 'audit', hash: 'abcdef12' },
      reportPath: 'project/report.md',
      fileTasks: [],
      canSendFile: true,
    }),
    PrepareFileInstruction: async req => { prep2.push(req); return { id: 'task-' + prep2.length, stage: 'prepared' }; },
    SendFileInstruction: async (id, ready) => { sent2.push({ id, ready }); throw new Error('响应丢失'); },
  }, { state: makeState() });
  await f2.controller.open({ reviewId: 'rev' });
  await f2.q('#review-feedback-send').click();
  assert.equal(f2.q('#review-feedback-send').disabled, true);
  await f2.q('#review-feedback-send').click();
  assert.equal(prep2.length, 1);
  assert.equal(sent2.length, 1);
  f2.controller.stop();

  // 3. Prepare failure before any task ID still permits retry and succeeds on next click.
  let prepCount = 0;
  const f3 = fixture({
    GetReviewFeedbackView: async id => ({
      review: { id, parentId: 'codex:parent', parentName: 'Codex', parentProvider: 'codex', dir: 'project' },
      report: { id: 'rep-1', body: 'audit', hash: 'abcdef12' },
      reportPath: 'project/report.md',
      fileTasks: [],
      canSendFile: true,
    }),
    PrepareFileInstruction: async () => {
      if (++prepCount === 1) throw new Error('原会话暂忙');
      return { id: 'task-ok', stage: 'prepared' };
    },
    SendFileInstruction: async id => ({ id, stage: 'accepted', message: '已接收' }),
  }, { state: makeState() });
  await f3.controller.open({ reviewId: 'rev' });
  await f3.q('#review-feedback-send').click();
  assert.equal(f3.q('#review-feedback-send').disabled, false);
  await f3.q('#review-feedback-send').click();
  assert.equal(prepCount, 2);
  assert.equal(f3.q('#review-feedback-overlay').hidden, true);
});

test('new report delivered during initial load shows stale-report prompt for v1, stays quiet when v2 is already loaded, and restores unread on load failure close', async () => {
  // 1. Initial load returns v1 after v2 review_report arrived -> keeps v1 pinned and surfaces refresh prompt.
  let finishInitial;
  let calls = 0;
  const f = fixture({
    GetReviewFeedbackView: () => {
      calls++;
      if (calls === 1) return new Promise(resolve => { finishInitial = resolve; });
      return Promise.resolve({
        review: { id: 'rev', parentId: 'codex:parent', parentName: 'A', dir: 'project' },
        report: { id: 'v2', body: 'report v2', hash: '22222222' },
        reportPath: 'project/report.md',
        fileTasks: [],
        canSendFile: true,
      });
    },
    CaptureReviewReport: async () => ({ id: 'v2', body: 'report v2', hash: '22222222' }),
  });
  const opening = f.controller.open({ reviewId: 'rev' });
  f.controller.observeDeliveryChanged({ kind: 'review_report', reviewId: 'rev', reportId: 'v2' });
  finishInitial({
    review: { id: 'rev', parentId: 'codex:parent', parentName: 'A', dir: 'project' },
    report: { id: 'v1', body: 'report v1', hash: '11111111' },
    reportPath: 'project/report.md',
    fileTasks: [],
    canSendFile: true,
  });
  await opening;
  const msg = () => f.q('.review-feedback-dialog').children.find(node => node.className === 'review-note');
  assert.equal(f.q('#review-report-preview').textContent, 'report v1');
  assert.match(msg().textContent, /检测到新版审核报告/);
  await f.q('#review-feedback-refresh').click();
  assert.equal(f.q('#review-report-preview').textContent, 'report v2');
  assert.doesNotMatch(msg().textContent, /检测到新版审核报告/);
  f.controller.stop();

  // 2. Initial load already returns v2 -> no false new-report warning.
  let finishAlreadyNew;
  let calls2 = 0;
  const v2View = {
    review: { id: 'rev', parentId: 'codex:parent', parentName: 'A', dir: 'project' },
    report: { id: 'v2', body: 'report v2', hash: '22222222' },
    reportPath: 'project/report.md',
    fileTasks: [],
    canSendFile: true,
  };
  const f2 = fixture({
    GetReviewFeedbackView: () => ++calls2 === 1
      ? new Promise(resolve => { finishAlreadyNew = resolve; })
      : Promise.resolve(v2View),
  });
  const opening2 = f2.controller.open({ reviewId: 'rev' });
  f2.controller.observeDeliveryChanged({ kind: 'review_report', reviewId: 'rev', reportId: 'v2' });
  finishAlreadyNew(v2View);
  await opening2;
  const msg2 = f2.q('.review-feedback-dialog').children.find(node => node.className === 'review-note');
  assert.doesNotMatch(msg2.textContent, /检测到新版审核报告/);
  f2.controller.stop();

  // 3. Initial load fails after v2 arrived and user closes -> unreadReviewReports retains rev with reportId v2.
  let rejectInitial;
  let calls3 = 0;
  const state3 = { unreadReviewReports: new Map(), handledReviewReports: new Set() };
  const f3 = fixture({
    GetReviewFeedbackView: () => ++calls3 === 1
      ? new Promise((_, reject) => { rejectInitial = reject; })
      : Promise.reject(new Error('load failed')),
  }, { state: state3 });
  const opening3 = f3.controller.open({ reviewId: 'rev' });
  f3.controller.observeDeliveryChanged({ kind: 'review_report', reviewId: 'rev', reportId: 'v2' });
  rejectInitial(new Error('load failed'));
  await opening3;
  f3.controller.close();
  assert.equal(state3.unreadReviewReports.get('rev'), 'v2');

  // 4. If v2 was already handled (e.g., autonomously sent) before close, failed load does not re-add unread.
  let rejectInitial4;
  let calls4 = 0;
  const state4 = { unreadReviewReports: new Map(), handledReviewReports: new Set() };
  const f4 = fixture({
    GetReviewFeedbackView: () => ++calls4 === 1
      ? new Promise((_, reject) => { rejectInitial4 = reject; })
      : Promise.reject(new Error('load failed')),
  }, { state: state4 });
  const opening4 = f4.controller.open({ reviewId: 'rev' });
  f4.controller.observeDeliveryChanged({ kind: 'review_report', reviewId: 'rev', reportId: 'v2' });
  state4.handledReviewReports.add('v2');
  rejectInitial4(new Error('load failed'));
  await opening4;
  f4.controller.close();
  assert.equal(state4.unreadReviewReports.has('rev'), false);
});

test('returning from AG confirmation enables opinion field before focusing and refreshes pending AG receipts', async () => {
  let taskStage = 'submitted';
  let reads = 0;
  const state = {
    terminals: new Map([['antigravity:parent', { exited: false }]]),
    closedTokens: new Set(), realToNew: new Map(), newToReal: new Map(), pendingNew: [],
    agentProviders: new Map([['antigravity', { fileSendMode: 'terminal_guarded' }]]),
  };
  const handoffs = [];
  const f = fixture({
    GetReviewFeedbackView: async () => {
      reads++;
      return {
        review: { id: 'rev', parentId: 'antigravity:parent', parentName: 'AG', parentProvider: 'antigravity', dir: 'project' },
        report: { id: 'rep-1', body: 'audit', hash: 'abcdef12' },
        reportPath: 'project/report.md',
        fileTasks: [{ id: 'task-ag', stage: taskStage, message: taskStage === 'accepted' ? '已接收' : '待核验' }],
        canSendFile: true,
      };
    },
  }, {
    state,
    onFileFeedback: async value => { handoffs.push(value); },
  });

  await f.controller.open({ reviewId: 'rev' });
  assert.equal(f.hasTimer(), true, 'initial submitted AG task arms backoff timer');
  f.q('#review-feedback-body').value = '保留草稿';

  // Enter confirmation dialog -> timer cleared; return while still submitted -> body enabled BEFORE focus and timer re-armed.
  await f.q('#review-feedback-send').click();
  assert.equal(f.hasTimer(), false);
  f.documentRef.activeElement = null;
  handoffs[0].onDismiss(true);
  assert.equal(f.q('#review-feedback-body').disabled, false);
  assert.equal(f.documentRef.activeElement, f.q('#review-feedback-body'), 'focus must succeed after body is re-enabled');
  await Promise.resolve();await Promise.resolve();
  assert.equal(reads, 2);
  assert.equal(f.hasTimer(), true, 'returning while AG task is still submitted must re-arm backoff polling');

  // Enter again, transition task to accepted while confirmation is shown, return -> record updates and timer stays off.
  await f.q('#review-feedback-send').click();
  taskStage = 'accepted';
  handoffs[1].onDismiss(true);
  await Promise.resolve();await Promise.resolve();
  assert.equal(reads, 3);
  assert.equal(f.q('.review-feedback-record').children[0].textContent, '已接收');
  assert.equal(f.hasTimer(), false, 'accepted receipt must stop backoff polling');
  assert.equal(f.q('#review-feedback-body').value, '保留草稿');
  f.controller.stop();
});

test('feedback intent defaults strictly to verify, supports explicit fix toggle, avoids duplicate 请读取, and resets on reopen', async () => {
  // 1. Codex direct RPC: verify default -> explicit fix (empty & with opinions) -> reset on reopen.
  const prepared = [];
  const state = {
    terminals: new Map([['codex:parent', { exited: false }]]),
    closedTokens: new Set(), realToNew: new Map(), newToReal: new Map(), pendingNew: [],
    agentProviders: new Map([['codex', { fileSendMode: 'rpc' }]]),
  };
  const f = fixture({
    GetReviewFeedbackView: async id => ({
      review: { id, parentId: 'codex:parent', parentName: 'Codex', parentProvider: 'codex', dir: 'project' },
      report: { id: 'rep-1', body: 'audit', hash: 'abcdef12' },
      reportPath: 'project/report.md',
      fileTasks: [],
      canSendFile: true,
    }),
    PrepareFileInstruction: async req => { prepared.push(req); return { id: 'task-' + prepared.length, stage: 'prepared' }; },
    SendFileInstruction: async id => ({ id, stage: 'accepted', message: '已接收' }),
  }, { state });

  await f.controller.open({ reviewId: 'rev' });
  assert.equal(f.q('#review-feedback-send').textContent, '回传审核报告');
  f.q('#review-feedback-mode-fix').click();
  assert.equal(f.q('#review-feedback-send').textContent, '回传报告并请求修复');
  await f.q('#review-feedback-send').click();
  assert.equal(prepared.length, 1);
  assert.match(prepared[0].instruction, /执行修复/);
  assert.doesNotMatch(prepared[0].instruction, /^请读取/);

  // Reopening MUST reset to verify mode (never sticky on fix).
  await f.controller.open({ reviewId: 'rev' });
  assert.equal(f.q('#review-feedback-send').textContent, '回传审核报告');
  f.q('#review-feedback-body').value = '仅修高优问题';
  f.q('#review-feedback-body').listeners.get('input')();
  f.q('#review-feedback-mode-fix').click();
  assert.equal(f.q('#review-feedback-send').textContent, '回传意见并请求修复');
  await f.q('#review-feedback-send').click();
  assert.equal(prepared.length, 2);
  assert.match(prepared[1].instruction, /补充意见.*执行修复/);
  f.controller.stop();

  // 2. Manual copy mode (Claude): verify copy never duplicates 请读取 and fix mode copies repair prompt.
  const fManual = fixture();
  await fManual.controller.open({ reviewId: 'rev' });
  await fManual.q('#review-feedback-send').click();
  assert.equal(fManual.copied.length, 1);
  assert.doesNotMatch(fManual.copied[0], /请读取「[^」]+」，请读取/);
  assert.match(fManual.copied[0], /核对这份审核报告/);

  fManual.q('#review-feedback-mode-fix').click();
  assert.equal(fManual.q('#review-feedback-send').textContent, '复制报告修复指令');
  await fManual.q('#review-feedback-send').click();
  assert.match(fManual.copied[1], /执行修复/);
  fManual.controller.stop();
});
