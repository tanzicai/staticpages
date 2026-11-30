/* =========================================================
   宿舍报修与维修工单系统
   前端业务逻辑与页面渲染
   ========================================================= */
'use strict';

/* ---------------- 常量与配置 ---------------- */
const STORE_KEY = 'dorm_repair_v1';
const ACCEPT_LIMIT_MIN = 40;          // 待接单超时（分钟）
const PROCESS_LIMIT_MIN = 24 * 60;    // 处理中超时（分钟）
const TRANSFER_LIMIT_MIN = 120;       // 转派请求有效期（分钟）
const DUP_WINDOW_MIN = 24 * 60;       // 重复报修识别窗口（分钟）
const REWORK_LIMIT = 3;               // 返工次数上限

const BUILDINGS = ['1号楼', '2号楼', '3号楼'];

const STATUS = {
  pending_dispatch: '待派单',
  pending_accept: '待接单',
  processing: '处理中',
  pending_review: '待验收',
  completed: '已完成',
  dispatch_failed: '派单失败(人工池)',
  suspended: '挂起中',
  reworking: '返工中',
  admin_intervention: '管理员介入',
  cancelled: '已取消'
};

const STATUS_COLOR = {
  pending_dispatch: '#7c3aed', pending_accept: '#d97706', processing: '#2563eb',
  pending_review: '#0f766e', completed: '#16a34a', dispatch_failed: '#dc2626',
  suspended: '#94a3b8', reworking: '#a21caf', admin_intervention: '#be123c', cancelled: '#cbd5e1'
};

const ROLE = { student: '学生', worker: '维修工', dispatcher: '调度员' };
const DEFAULT_VIEW = { student: 'new', worker: 'assigned', dispatcher: 'board' };

// 合法状态流转表；任何不在此表中的跳转都会在 changeStatus 中被拦截
const TRANSITIONS = {
  pending_dispatch: ['pending_accept', 'dispatch_failed', 'cancelled'],
  dispatch_failed: ['pending_accept', 'cancelled'],
  pending_accept: ['processing', 'dispatch_failed', 'cancelled'],
  processing: ['pending_review', 'suspended', 'pending_accept', 'cancelled'],
  suspended: ['processing', 'cancelled'],
  pending_review: ['completed', 'reworking', 'admin_intervention', 'cancelled'],
  reworking: ['processing', 'cancelled'],
  admin_intervention: ['processing', 'completed', 'cancelled'],
  completed: [],
  cancelled: []
};

// 计入维修工「手上工单数」的状态
const ASSIGNED_ACTIVE = ['pending_accept', 'processing', 'suspended', 'pending_review', 'reworking', 'admin_intervention'];

let db = null;
let ui = {
  role: 'student', userId: null, view: 'new', filterStatus: '',
  draft: null, pendingForm: null, formFromDetail: null
};

/* ---------------- 通用工具 ---------------- */
function uid(p) { return p + '-' + Math.random().toString(36).slice(2, 9); }
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function pad(n) { return String(n).padStart(2, '0'); }
function fmt(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function dur(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return h ? (h + ' 小时' + (m ? ' ' + m + ' 分钟' : '')) : (m + ' 分钟');
}
function simNow() { return Date.now() + ((db && db.meta && db.meta.clockOffsetMs) || 0); }

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(db)); }
  catch (e) { toast('数据保存失败，请减少上传图片数量', 'error'); }
}

function T(id) { return db.tickets.find(t => t.id === id) || null; }
function U(id) { return db.users.find(u => u.id === id) || null; }
function W(id) { return db.workers.find(w => w.id === id) || null; }
function FT(id) { return db.faultTypes.find(f => f.id === id) || null; }
function M(id) { return db.materials.find(m => m.id === id) || null; }
function curUser() { return U(ui.userId) || db.users[0]; }
function curWorker() { const u = curUser(); return (u && u.workerId) ? W(u.workerId) : null; }
function curWorkerId() { const w = curWorker(); return w ? w.id : null; }
function workerLoad(wid) { return db.tickets.filter(t => t.assigneeId === wid && ASSIGNED_ACTIVE.includes(t.status)).length; }

/* 供外部（自测脚本）访问的最小接口，不影响页面运行 */
function getDB() { return db; }
function setUI(patch) { Object.assign(ui, patch); }
function ensureDB() {
  if (!db) { db = load() || seedDB(); save(); if (!ui.draft) ui.draft = blankDraft(); }
  return db;
}

/* ---------------- 初始业务数据 ---------------- */
function seedDB() {
  const base = Date.now();
  const H = 3600000, M = 60000, D = 24 * H;
  const TL = (at, actor, action, from, to, note) => ({ id: uid('tl'), at, actor, action, from, to, note: note || '' });

  const users = [
    { id: 'u-s1', name: '陈小雨', role: 'student', building: '1号楼', room: '301' },
    { id: 'u-s2', name: '林浩', role: 'student', building: '2号楼', room: '205' },
    { id: 'u-s3', name: '周敏', role: 'student', building: '3号楼', room: '412' },
    { id: 'u-s4', name: '吴迪', role: 'student', building: '1号楼', room: '108' },
    { id: 'u-w1', name: '张建国', role: 'worker', workerId: 'w1' },
    { id: 'u-w2', name: '李电工', role: 'worker', workerId: 'w2' },
    { id: 'u-w3', name: '王木匠', role: 'worker', workerId: 'w3' },
    { id: 'u-w4', name: '赵网络', role: 'worker', workerId: 'w4' },
    { id: 'u-d1', name: '调度中心', role: 'dispatcher' }
  ];

  // 4 名维修工：赵网络离岗且是唯一具备「网络」技能的人
  const workers = [
    { id: 'w1', userId: 'u-w1', name: '张建国', skills: ['水工', '木工'], buildings: ['1号楼', '2号楼'], onDuty: true },
    { id: 'w2', userId: 'u-w2', name: '李电工', skills: ['电工', '制冷'], buildings: ['1号楼', '3号楼'], onDuty: true },
    { id: 'w3', userId: 'u-w3', name: '王木匠', skills: ['木工', '综合'], buildings: ['2号楼', '3号楼'], onDuty: true },
    { id: 'w4', userId: 'u-w4', name: '赵网络', skills: ['网络'], buildings: ['1号楼'], onDuty: false }
  ];

  const faultTypes = [
    { id: 'f1', name: '水管漏水 / 龙头损坏', skill: '水工', acceptLimit: 40 },
    { id: 'f2', name: '电路故障 / 灯具不亮', skill: '电工', acceptLimit: 40 },
    { id: 'f3', name: '门窗家具损坏', skill: '木工', acceptLimit: 40 },
    { id: 'f4', name: '空调不制冷', skill: '制冷', acceptLimit: 40 },
    { id: 'f5', name: '宿舍网络故障', skill: '网络', acceptLimit: 40 },
    { id: 'f6', name: '卫浴堵塞 / 综合维修', skill: '综合', acceptLimit: 40 }
  ];

  const materials = [
    { id: 'm1', name: '水龙头', stock: 12 },
    { id: 'm2', name: 'PVC 管（米）', stock: 30 },
    { id: 'm3', name: 'LED 灯管', stock: 8 },
    { id: 'm4', name: '开关面板', stock: 0 },
    { id: 'm5', name: '门锁', stock: 6 },
    { id: 'm6', name: '网线（米）', stock: 50 },
    { id: 'm7', name: '制冷剂', stock: 4 },
    { id: 'm8', name: '保险丝', stock: 15 }
  ];

  const tickets = [];
  function push(o) {
    tickets.push({
      id: o.id, reporterId: o.reporterId, building: o.building, room: o.room,
      faultTypeId: o.faultTypeId, description: o.description, images: [],
      status: o.status, assigneeId: o.assigneeId || null,
      reworkCount: o.reworkCount || 0, createdAt: o.createdAt,
      stageTimes: o.stageTimes || {}, timeline: o.timeline || [],
      dispatchReason: o.dispatchReason || '', dispatchedAt: o.dispatchedAt || null,
      acceptedAt: o.acceptedAt || null, result: o.result || '',
      materialsUsed: o.materialsUsed || [], rating: o.rating || null,
      suspendReason: o.suspendReason || '', reworkReason: o.reworkReason || '',
      diffNote: o.diffNote || '', linkedTo: null, linkedReports: [],
      transferPending: o.transferPending || null, progress: o.progress || [],
      cancelReason: '', adminRequest: null, acceptLimit: 40
    });
  }

  const R1 = '派给 张建国：技能「水工」匹配 · 负责 1号楼 · 当前在手 0 单（候选中最少）';
  const R2 = '派给 王木匠：技能「木工」匹配 · 负责 2号楼 · 当前在手 0 单（候选中最少）';
  const R3 = '派给 李电工：技能「制冷」匹配 · 负责 3号楼 · 当前在手 0 单（候选中最少）';
  const R4 = '派给 李电工：技能「电工」匹配 · 负责 1号楼 · 当前在手 0 单（候选中最少）';

  // 1 已完成
  push({
    id: 'WO-2026-0001', reporterId: 'u-s1', building: '1号楼', room: '301', faultTypeId: 'f1',
    description: '洗手台下方水管接口漏水，地面积水，已先用盆接住。', status: 'completed', assigneeId: 'w1',
    createdAt: base - 6 * D,
    stageTimes: { pending_dispatch: base - 6 * D, pending_accept: base - 6 * D + 2 * M, processing: base - 6 * D + 18 * M, pending_review: base - 6 * D + 3 * H, completed: base - 5 * D },
    dispatchReason: R1,
    result: '更换水龙头密封圈并重新紧固接口，试水 10 分钟无渗漏。',
    materialsUsed: [{ materialId: 'm1', name: '水龙头', qty: 1 }],
    rating: { stars: 5, comment: '响应很快，师傅还帮我把地面积水清理了，点赞。', at: base - 5 * D },
    timeline: [
      TL(base - 6 * D, '陈小雨', '提交报修', '', 'pending_dispatch', '洗手台下方水管接口漏水，地面积水。'),
      TL(base - 6 * D + 2 * M, '系统自动派单', '自动派单给 张建国', 'pending_dispatch', 'pending_accept', R1),
      TL(base - 6 * D + 18 * M, '张建国', '维修工接单', 'pending_accept', 'processing', '已接单，携带水工工具上门。'),
      TL(base - 6 * D + 3 * H, '张建国', '提交维修结果', 'processing', 'pending_review', '更换密封圈并紧固接口；使用材料：水龙头 ×1。'),
      TL(base - 5 * D, '陈小雨', '确认完成并评价', 'pending_review', 'completed', '5 星：响应很快，师傅还帮我把地面积水清理了。')
    ]
  });

  // 2 待验收
  push({
    id: 'WO-2026-0002', reporterId: 'u-s2', building: '2号楼', room: '205', faultTypeId: 'f3',
    description: '衣柜门合页脱落，门板斜挂，担心砸到人。', status: 'pending_review', assigneeId: 'w3',
    createdAt: base - 2 * D,
    stageTimes: { pending_dispatch: base - 2 * D, pending_accept: base - 2 * D + 3 * M, processing: base - 2 * D + 25 * M, pending_review: base - 1 * D },
    dispatchReason: R2,
    result: '更换合页 2 只并校正门板，开合正常。',
    materialsUsed: [{ materialId: 'm5', name: '门锁', qty: 1 }, { materialId: 'm2', name: 'PVC 管（米）', qty: 1 }],
    timeline: [
      TL(base - 2 * D, '林浩', '提交报修', '', 'pending_dispatch', '衣柜门合页脱落，门板斜挂。'),
      TL(base - 2 * D + 3 * M, '系统自动派单', '自动派单给 王木匠', 'pending_dispatch', 'pending_accept', R2),
      TL(base - 2 * D + 25 * M, '王木匠', '维修工接单', 'pending_accept', 'processing', '已接单，带合页与螺丝刀上门。'),
      TL(base - 2 * D + 2 * H, '王木匠', '记录处理过程', 'processing', 'processing', '拆下旧合页，门板需重新定位打孔。'),
      TL(base - 1 * D, '王木匠', '提交维修结果', 'processing', 'pending_review', '更换合页并校正门板，等待学生验收。')
    ]
  });

  // 3 处理中
  push({
    id: 'WO-2026-0003', reporterId: 'u-s3', building: '3号楼', room: '412', faultTypeId: 'f4',
    description: '空调开机后只送风不制冷，运行灯闪烁。', status: 'processing', assigneeId: 'w2',
    createdAt: base - 1 * D,
    stageTimes: { pending_dispatch: base - 1 * D, pending_accept: base - 1 * D + 4 * M, processing: base - 3 * H },
    dispatchReason: R3,
    progress: [{ at: base - 2 * H, by: '李电工', text: '检测外机压力偏低，初步判断缺制冷剂，准备补加。' }],
    timeline: [
      TL(base - 1 * D, '周敏', '提交报修', '', 'pending_dispatch', '空调开机后只送风不制冷。'),
      TL(base - 1 * D + 4 * M, '系统自动派单', '自动派单给 李电工', 'pending_dispatch', 'pending_accept', R3),
      TL(base - 3 * H, '李电工', '维修工接单', 'pending_accept', 'processing', '已接单，携带压力表与制冷剂上门。'),
      TL(base - 2 * H, '李电工', '记录处理过程', 'processing', 'processing', '检测外机压力偏低，初步判断缺制冷剂，准备补加。')
    ]
  });

  // 4 待接单（10 分钟前派单，快进 1 小时后即超时）
  push({
    id: 'WO-2026-0004', reporterId: 'u-s4', building: '1号楼', room: '108', faultTypeId: 'f2',
    description: '宿舍主灯不亮，更换过灯泡仍不亮，怀疑开关或线路问题。', status: 'pending_accept', assigneeId: 'w2',
    createdAt: base - 12 * M, dispatchedAt: base - 10 * M,
    stageTimes: { pending_dispatch: base - 12 * M, pending_accept: base - 10 * M },
    dispatchReason: R4,
    timeline: [
      TL(base - 12 * M, '吴迪', '提交报修', '', 'pending_dispatch', '主灯不亮，换过灯泡仍不亮。'),
      TL(base - 10 * M, '系统自动派单', '自动派单给 李电工', 'pending_dispatch', 'pending_accept', R4)
    ]
  });

  // 5 处理中且已超时（接单 30 小时前），并挂一条待处理的转派请求
  push({
    id: 'WO-2026-0005', reporterId: 'u-s1', building: '2号楼', room: '205', faultTypeId: 'f1',
    description: '卫生间地漏返水并有异味，晚上更明显。', status: 'processing', assigneeId: 'w1',
    createdAt: base - 32 * H, acceptedAt: base - 30 * H,
    stageTimes: { pending_dispatch: base - 32 * H, pending_accept: base - 32 * H + 3 * M, processing: base - 30 * H },
    dispatchReason: '派给 张建国：技能「水工」匹配 · 负责 2号楼 · 当前在手 0 单（候选中最少）',
    transferPending: { requestId: 'tr-seed-1', toWorkerId: 'w3', toName: '王木匠', at: base - 90 * M },
    timeline: [
      TL(base - 32 * H, '陈小雨', '提交报修', '', 'pending_dispatch', '卫生间地漏返水并有异味。'),
      TL(base - 32 * H + 3 * M, '系统自动派单', '自动派单给 张建国', 'pending_dispatch', 'pending_accept', '技能匹配、覆盖楼栋且当时在手工单最少。'),
      TL(base - 30 * H, '张建国', '维修工接单', 'pending_accept', 'processing', '已接单，需排查楼下主管堵塞。'),
      TL(base - 90 * M, '张建国', '发起转派申请 → 王木匠', 'processing', 'processing', '原因：手上工单较多，且该单需二次上门，请求协助处理。等待对方同意（2 小时内未处理将自动失败）。')
    ]
  });

  // 6 返工中
  push({
    id: 'WO-2026-0006', reporterId: 'u-s3', building: '3号楼', room: '412', faultTypeId: 'f6',
    description: '洗手池下水慢，倒水会反涌到地面。', status: 'reworking', assigneeId: 'w3',
    reworkCount: 1, createdAt: base - 3 * D,
    stageTimes: { pending_dispatch: base - 3 * D, pending_accept: base - 3 * D + 2 * M, processing: base - 3 * D + 20 * M, pending_review: base - 1 * D, reworking: base - 5 * H },
    reworkReason: '疏通后仍返水，感觉只是把表面杂物清掉了，主管问题没解决。',
    dispatchReason: '派给 王木匠：技能「综合」匹配 · 负责 3号楼 · 当前在手 0 单（候选中最少）',
    timeline: [
      TL(base - 3 * D, '周敏', '提交报修', '', 'pending_dispatch', '洗手池下水慢，倒水会反涌。'),
      TL(base - 3 * D + 2 * M, '系统自动派单', '自动派单给 王木匠', 'pending_dispatch', 'pending_accept', '技能「综合」匹配且负责 3号楼。'),
      TL(base - 3 * D + 20 * M, '王木匠', '维修工接单', 'pending_accept', 'processing', '已接单。'),
      TL(base - 1 * D, '王木匠', '提交维修结果', 'processing', 'pending_review', '已用疏通簧清理存水弯，试水正常。'),
      TL(base - 5 * H, '周敏', '申请返工（第 1 次）', 'pending_review', 'reworking', '返工原因：疏通后仍返水；工单重新指派给原维修工 王木匠，等待其重新接手。')
    ]
  });

  // 7 挂起中
  push({
    id: 'WO-2026-0007', reporterId: 'u-s4', building: '1号楼', room: '108', faultTypeId: 'f1',
    description: '阳台水龙头关不紧，持续滴水。', status: 'suspended', assigneeId: 'w1',
    createdAt: base - 20 * H,
    stageTimes: { pending_dispatch: base - 20 * H, pending_accept: base - 20 * H + 2 * M, processing: base - 18 * H, suspended: base - 16 * H },
    suspendReason: '缺料：需更换水龙头阀芯，仓管补货中',
    dispatchReason: '派给 张建国：技能「水工」匹配 · 负责 1号楼 · 当前在手 0 单（候选中最少）',
    timeline: [
      TL(base - 20 * H, '吴迪', '提交报修', '', 'pending_dispatch', '阳台水龙头关不紧，持续滴水。'),
      TL(base - 20 * H + 2 * M, '系统自动派单', '自动派单给 张建国', 'pending_dispatch', 'pending_accept', '技能匹配且负责 1号楼。'),
      TL(base - 18 * H, '张建国', '维修工接单', 'pending_accept', 'processing', '已接单，上门检查。'),
      TL(base - 16 * H, '张建国', '维修中断（挂起）', 'processing', 'suspended', '中断原因：缺料：需更换水龙头阀芯，仓管补货中。工单挂起，备件到位后可恢复。')
    ]
  });

  // 8 派单失败（人工池）
  push({
    id: 'WO-2026-0008', reporterId: 'u-s3', building: '3号楼', room: '412', faultTypeId: 'f5',
    description: '宿舍网口完全无网络，室友的电脑也连不上，已重启路由器。', status: 'dispatch_failed', assigneeId: null,
    createdAt: base - 4 * H,
    stageTimes: { pending_dispatch: base - 4 * H, dispatch_failed: base - 4 * H },
    dispatchReason: '自动派单失败：无在岗维修工具备「网络」技能（唯一具备该技能的 赵网络 已离岗），工单进入人工池等待调度员手工派单',
    timeline: [
      TL(base - 4 * H, '周敏', '提交报修', '', 'pending_dispatch', '宿舍网口完全无网络，已重启路由器。'),
      TL(base - 4 * H, '系统自动派单', '自动派单失败，进入人工池', 'pending_dispatch', 'dispatch_failed', '无在岗维修工具备「网络」技能（赵网络 离岗）。')
    ]
  });

  // 9 已取消
  push({
    id: 'WO-2026-0009', reporterId: 'u-s2', building: '2号楼', room: '205', faultTypeId: 'f4',
    description: '空调遥控无反应，面板不亮。', status: 'cancelled', assigneeId: null,
    createdAt: base - 2 * D,
    stageTimes: { pending_dispatch: base - 2 * D, dispatch_failed: base - 2 * D, cancelled: base - 2 * D + 40 * M },
    dispatchReason: '自动派单失败：具备「制冷」技能的在岗维修工均不负责 2号楼，工单进入人工池等待调度员手工派单',
    cancelReason: '同学自行借到备用空调，问题已不需要上门，撤销报修。',
    timeline: [
      TL(base - 2 * D, '林浩', '提交报修', '', 'pending_dispatch', '空调遥控无反应，面板不亮。'),
      TL(base - 2 * D, '系统自动派单', '自动派单失败，进入人工池', 'pending_dispatch', 'dispatch_failed', '2号楼无在岗制冷技能维修工。'),
      TL(base - 2 * D + 40 * M, '林浩', '取消工单', 'dispatch_failed', 'cancelled', '同学自行借到备用空调，撤销报修。')
    ]
  });

  // 10 待验收且已返工 3 次
  push({
    id: 'WO-2026-0010', reporterId: 'u-s4', building: '1号楼', room: '108', faultTypeId: 'f3',
    description: '书桌抽屉滑轨卡死，拉不开。', status: 'pending_review', assigneeId: 'w1',
    reworkCount: 3, createdAt: base - 5 * D,
    stageTimes: { pending_dispatch: base - 5 * D, pending_accept: base - 5 * D + 2 * M, processing: base - 2 * D, pending_review: base - 8 * H },
    dispatchReason: '派给 张建国：技能「木工」匹配 · 负责 1号楼 · 当前在手 0 单（候选中最少）',
    result: '第 3 次返工：已整体更换滑轨并加固桌体，等待验收。',
    timeline: [
      TL(base - 5 * D, '吴迪', '提交报修', '', 'pending_dispatch', '书桌抽屉滑轨卡死，拉不开。'),
      TL(base - 5 * D + 2 * M, '系统自动派单', '自动派单给 张建国', 'pending_dispatch', 'pending_accept', '技能「木工」匹配且负责 1号楼。'),
      TL(base - 4 * D, '吴迪', '申请返工（第 1 次）', 'pending_review', 'reworking', '抽屉仍然卡涩。'),
      TL(base - 3 * D, '吴迪', '申请返工（第 2 次）', 'pending_review', 'reworking', '滑轨异响未解决。'),
      TL(base - 2 * D, '吴迪', '申请返工（第 3 次）', 'pending_review', 'reworking', '希望彻底更换滑轨。'),
      TL(base - 8 * H, '张建国', '提交维修结果', 'processing', 'pending_review', '第 3 次返工：整体更换滑轨并加固桌体。')
    ]
  });

  // 11 待接单且已超时（派单 70 分钟前）
  push({
    id: 'WO-2026-0011', reporterId: 'u-s1', building: '1号楼', room: '301', faultTypeId: 'f3',
    description: '椅子靠背断裂，螺丝孔滑丝。', status: 'pending_accept', assigneeId: 'w1',
    createdAt: base - 75 * M, dispatchedAt: base - 70 * M,
    stageTimes: { pending_dispatch: base - 75 * M, pending_accept: base - 70 * M },
    dispatchReason: '派给 张建国：技能「木工」匹配 · 负责 1号楼 · 当前在手 0 单（候选中最少）',
    timeline: [
      TL(base - 75 * M, '陈小雨', '提交报修', '', 'pending_dispatch', '椅子靠背断裂，螺丝孔滑丝。'),
      TL(base - 70 * M, '系统自动派单', '自动派单给 张建国', 'pending_dispatch', 'pending_accept', '技能「木工」匹配且负责 1号楼。')
    ]
  });

  const transferRequests = [{
    id: 'tr-seed-1', ticketId: 'WO-2026-0005',
    fromWorkerId: 'w1', fromName: '张建国', toWorkerId: 'w3', toName: '王木匠',
    reason: '手上工单较多，且该单需二次上门，请求协助处理',
    createdAt: base - 90 * M, status: 'pending', resolvedAt: null, resolvedBy: ''
  }];

  return {
    users, workers, faultTypes, tickets, materials, transferRequests,
    meta: { clockOffsetMs: 0, seq: 12 }
  };
}

/* =========================================================
   业务核心：所有业务判断集中在这一段
   ========================================================= */

/** 写入时间线（每次状态变化、以及关键动作都会记录：谁/何时/做了什么/从什么状态到什么状态） */
function addTimeline(t, actor, action, note, from, to) {
  t.timeline = t.timeline || [];
  t.timeline.push({
    id: uid('tl'), at: simNow(), actor: actor,
    action: action, from: from || t.status, to: to || t.status, note: note || ''
  });
}

/** 唯一的状态变更入口：校验合法性 → 改状态 → 记阶段时间 → 写时间线 → 持久化 */
function changeStatus(ticketId, to, actor, action, opts) {
  opts = opts || {};
  const t = T(ticketId);
  if (!t) { toast('工单不存在', 'error'); return false; }
  if (!STATUS[to]) { toast('未知目标状态：' + to, 'error'); return false; }
  const from = t.status;
  const allowed = TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    toast('非法操作已拦截：「' + STATUS[from] + '」不能直接变为「' + STATUS[to] + '」', 'error');
    return false;
  }
  t.status = to;
  t.stageTimes = t.stageTimes || {};
  t.stageTimes[to] = simNow();   // 同时作为该阶段的超时计时基准
  if (opts.patch) Object.assign(t, opts.patch);
  addTimeline(t, actor, action, opts.note || '', from, to);
  save();
  return true;
}

/** 自动派单：技能匹配 + 负责楼栋 + 在岗 + 在手工单最少；失败进入人工池；也支持调度员手工派单 */
function dispatchTicket(ticketId, opts) {
  opts = opts || {};
  const t = T(ticketId);
  if (!t) { toast('工单不存在', 'error'); return false; }
  const ft = FT(t.faultTypeId);
  const need = ft ? ft.skill : '综合';
  const limit = (ft && ft.acceptLimit) || ACCEPT_LIMIT_MIN;

  if (opts.manualWorkerId) {
    const w = W(opts.manualWorkerId);
    if (!w) { toast('请选择要派给的维修工', 'error'); return false; }
    if (!w.onDuty) { toast(w.name + ' 当前离岗，无法派单，请选择在岗维修工', 'error'); return false; }
    const skillTxt = w.skills.includes(need) ? '技能「' + need + '」匹配' : '技能「' + need + '」不匹配（强制派单）';
    const bldTxt = w.buildings.includes(t.building) ? '负责 ' + t.building : '不负责 ' + t.building + '（强制派单）';
    const reason = '调度员手工派单给 ' + w.name + '：' + skillTxt + '；' + bldTxt + ' · 当前在手 ' + workerLoad(w.id) + ' 单' + (opts.note ? ' · ' + opts.note : '');
    return changeStatus(ticketId, 'pending_accept', opts.actor || '调度中心', '调度员手工派单', {
      patch: { assigneeId: w.id, dispatchReason: reason, dispatchedAt: simNow(), acceptLimit: limit, manualDispatch: true },
      note: reason
    });
  }

  const onDuty = db.workers.filter(w => w.onDuty);
  const withSkill = onDuty.filter(w => w.skills.includes(need));
  const candidates = withSkill.filter(w => w.buildings.includes(t.building));

  if (!candidates.length) {
    const onlyOne = db.workers.filter(w => w.skills.includes(need)).map(w => w.name).join('、') || '—';
    const parts = [];
    if (!onDuty.length) parts.push('当前无在岗维修工');
    else if (!withSkill.length) parts.push('无在岗维修工具备「' + need + '」技能（唯一具备该技能的 ' + onlyOne + ' 已离岗）');
    else parts.push('具备「' + need + '」技能的在岗维修工均不负责 ' + t.building);
    const reason = '自动派单失败：' + parts.join('；') + '，工单进入人工池等待调度员手工派单';
    return changeStatus(ticketId, 'dispatch_failed', '系统自动派单', '自动派单失败，进入人工池', {
      patch: { assigneeId: null, dispatchReason: reason, acceptLimit: limit }, note: reason
    });
  }

  candidates.sort((a, b) => workerLoad(a.id) - workerLoad(b.id) || a.id.localeCompare(b.id));
  const w = candidates[0];
  const reason = '派给 ' + w.name + '：技能「' + need + '」匹配 · 负责 ' + t.building +
    ' · 当前在手 ' + workerLoad(w.id) + ' 单（' + candidates.length + ' 名候选人中最少）';
  return changeStatus(ticketId, 'pending_accept', '系统自动派单', '自动派单给 ' + w.name, {
    patch: { assigneeId: w.id, dispatchReason: reason, dispatchedAt: simNow(), acceptLimit: limit, manualDispatch: false },
    note: reason
  });
}

/** 重复报修识别：同一楼栋房间 + 同一故障类型，24 小时内已存在工单 */
function checkDuplicate(building, room, faultTypeId) {
  const cutoff = simNow() - DUP_WINDOW_MIN * 60000;
  return db.tickets.filter(t =>
    t.building === building && t.room === room && t.faultTypeId === faultTypeId &&
    t.createdAt >= cutoff && t.status !== 'cancelled' && !t.linkedTo
  ).sort((a, b) => b.createdAt - a.createdAt);
}

/** 超时判断：待接单 > 40 分钟、处理中 > 24 小时；基于系统时间 */
function checkTimeout(t) {
  const now = simNow();
  let base = null, limit = 0, rule = '';
  if (t.status === 'pending_accept') {
    base = (t.stageTimes && t.stageTimes.pending_accept) || t.dispatchedAt || t.createdAt;
    limit = t.acceptLimit || ACCEPT_LIMIT_MIN;
    rule = '待接单超过 ' + limit + ' 分钟';
  } else if (t.status === 'processing') {
    base = (t.stageTimes && t.stageTimes.processing) || t.acceptedAt || t.createdAt;
    limit = PROCESS_LIMIT_MIN;
    rule = '处理中超过 ' + (PROCESS_LIMIT_MIN / 60) + ' 小时';
  } else {
    return { timeout: false, minutes: 0, remain: 0, rule: '' };
  }
  const over = Math.floor((now - base) / 60000) - limit;
  return { timeout: over > 0, minutes: over > 0 ? over : 0, remain: over > 0 ? 0 : -over, base: base, limit: limit, rule: rule };
}
function checkAllTimeouts() {
  return db.tickets.filter(t => checkTimeout(t).timeout).map(t => ({ ticket: t, info: checkTimeout(t) }));
}

/** 转派请求超过 2 小时未处理 → 判定失败，工单退回原维修工 */
function checkTransferTimeout() {
  let n = 0;
  db.transferRequests.forEach(r => {
    if (r.status !== 'pending') return;
    if (simNow() - r.createdAt > TRANSFER_LIMIT_MIN * 60000) {
      r.status = 'expired'; r.resolvedAt = simNow(); r.resolvedBy = '系统（超时自动判定）';
      const t = T(r.ticketId);
      if (t) {
        t.transferPending = null;
        t.assigneeId = r.fromWorkerId;
        addTimeline(t, '系统', '转派失败（超时）：退回原维修工',
          r.toName + ' 超过 2 小时未处理转派请求，工单退回原维修工 ' + r.fromName + '。原转派原因：' + r.reason,
          t.status, t.status);
      }
      n++;
    }
  });
  if (n) save();
  return n;
}

/** 提交报修（含重复报修的"关联原单 / 仍然新建"处理） */
function submitRepair(form, opts) {
  opts = opts || {};
  const building = String(form.building || '').trim();
  const room = String(form.room || '').trim();
  const faultTypeId = String(form.faultTypeId || '').trim();
  const description = String(form.description || '').trim();
  const images = (form.images || []).slice();

  if (!building || !room || !faultTypeId || !description) {
    toast('请完整填写楼栋、房间号、故障类型和问题描述', 'error'); return null;
  }
  if (opts.forceNew && !String(opts.diffNote || '').trim()) {
    toast('选择「仍然新建」时必须填写差异说明', 'error'); return null;
  }
  if (opts.linkTo) {
    const origin = T(opts.linkTo);
    if (!origin) { toast('原工单不存在', 'error'); return null; }
    origin.linkedReports = origin.linkedReports || [];
    origin.linkedReports.push({ at: simNow(), by: curUser().name, description: description });
    addTimeline(origin, curUser().name, '关联重复报修', '学生选择关联到本工单，补充说明：' + description, origin.status, origin.status);
    save();
    toast('已关联到原工单 ' + origin.id + '，未新建工单', 'success');
    return { ticket: origin, linked: true, duplicate: false };
  }
  if (!opts.forceNew) {
    const dup = checkDuplicate(building, room, faultTypeId);
    if (dup.length) return { duplicate: dup };
  }

  const seq = db.meta.seq++;
  const year = new Date(simNow()).getFullYear();
  const id = 'WO-' + year + '-' + String(seq).padStart(4, '0');
  const t = {
    id: id, reporterId: curUser().id, building: building, room: room, faultTypeId: faultTypeId,
    description: description, images: images, status: 'pending_dispatch', assigneeId: null,
    reworkCount: 0, createdAt: simNow(), stageTimes: { pending_dispatch: simNow() }, timeline: [],
    dispatchReason: '', dispatchedAt: null, acceptedAt: null, result: '', materialsUsed: [],
    rating: null, suspendReason: '', reworkReason: '', diffNote: String(opts.diffNote || ''),
    linkedTo: null, linkedReports: [], transferPending: null, progress: [],
    cancelReason: '', adminRequest: null, acceptLimit: 40
  };
  db.tickets.unshift(t);
  addTimeline(t, curUser().name, '提交报修', description + (t.diffNote ? '（差异说明：' + t.diffNote + '）' : ''), '', 'pending_dispatch');
  save();

  dispatchTicket(id);
  const fresh = T(id);
  if (fresh.status === 'dispatch_failed') toast('工单 ' + id + ' 自动派单失败，已进入人工池，等待调度员手工派单', 'warn');
  else toast('报修提交成功：' + id + '，已自动派单', 'success');
  return { ticket: fresh, linked: false, duplicate: false };
}

function needAssignee(t) {
  const wid = curWorkerId();
  if (!wid || t.assigneeId !== wid) { toast('只能操作派给自己的工单，请先切换对应维修工身份', 'error'); return false; }
  return true;
}

function acceptTicket(id) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'pending_accept') { toast('仅「待接单」工单可以接单', 'error'); return false; }
  if (!needAssignee(t)) return false;
  return changeStatus(id, 'processing', curUser().name, '维修工接单', {
    patch: { acceptedAt: simNow() }, note: curUser().name + ' 已接单，开始处理。'
  });
}

function addProgress(id, text) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'processing') { toast('仅「处理中」工单可以记录处理过程', 'error'); return false; }
  if (!needAssignee(t)) return false;
  if (!String(text || '').trim()) { toast('请填写处理过程', 'error'); return false; }
  t.progress = t.progress || [];
  t.progress.push({ at: simNow(), by: curUser().name, text: String(text).trim() });
  addTimeline(t, curUser().name, '记录处理过程', String(text).trim(), t.status, t.status);
  save(); toast('处理过程已记入时间线', 'success'); return true;
}

function suspendTicket(id, reason, note) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'processing') { toast('仅「处理中」工单可以办理维修中断', 'error'); return false; }
  if (!needAssignee(t)) return false;
  if (!reason) { toast('请选择中断原因', 'error'); return false; }
  const full = reason + (note ? '：' + note : '');
  return changeStatus(id, 'suspended', curUser().name, '维修中断（挂起）', {
    patch: { suspendReason: full }, note: '中断原因：' + full + '。工单挂起，备件/条件具备后可恢复为处理中。'
  });
}

function resumeTicket(id) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'suspended') { toast('仅「挂起中」工单可以恢复', 'error'); return false; }
  if (!needAssignee(t)) return false;
  return changeStatus(id, 'processing', curUser().name, '恢复维修', {
    patch: { suspendReason: '' }, note: '中断条件已解除，工单恢复为处理中，处理时长重新计时。'
  });
}

function submitResult(id, result, used) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'processing') { toast('仅「处理中」工单可以提交维修结果', 'error'); return false; }
  if (!needAssignee(t)) return false;
  if (!String(result || '').trim()) { toast('请填写处理结果', 'error'); return false; }
  used = used || [];
  for (const u of used) {
    const m = M(u.materialId);
    if (!m || m.stock < u.qty) {
      toast('材料「' + (u.name || '—') + '」库存不足（现有 ' + (m ? m.stock : 0) + '），请调整数量', 'error');
      return false;
    }
  }
  const ok = changeStatus(id, 'pending_review', curUser().name, '提交维修结果', {
    patch: { result: String(result).trim(), materialsUsed: used, submittedAt: simNow() },
    note: String(result).trim() + (used.length ? '；使用材料：' + used.map(u => u.name + ' ×' + u.qty).join('、') : '；未使用材料')
  });
  if (!ok) return false;
  used.forEach(u => { const m = M(u.materialId); if (m) m.stock -= u.qty; });
  save(); toast('维修结果已提交，等待学生验收', 'success'); return true;
}

function confirmComplete(id, stars, comment) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'pending_review') { toast('仅「待验收」工单可以确认完成', 'error'); return false; }
  if (t.reporterId !== curUser().id) { toast('只能验收自己报修的工单', 'error'); return false; }
  const s = Number(stars);
  if (!(s >= 1 && s <= 5)) { toast('请选择 1-5 星评价', 'error'); return false; }
  return changeStatus(id, 'completed', curUser().name, '确认完成并评价', {
    patch: { rating: { stars: s, comment: String(comment || '').trim(), at: simNow() }, completedAt: simNow() },
    note: s + ' 星评价：' + (String(comment || '').trim() || '（无文字评价）')
  });
}

function rateTicket(id, stars, comment) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'completed') { toast('仅「已完成」工单可以评价', 'error'); return false; }
  if (t.reporterId !== curUser().id) { toast('只能评价自己报修的工单', 'error'); return false; }
  const s = Number(stars);
  if (!(s >= 1 && s <= 5)) { toast('请选择 1-5 星评价', 'error'); return false; }
  t.rating = { stars: s, comment: String(comment || '').trim(), at: simNow() };
  addTimeline(t, curUser().name, '补充/修改评价', s + ' 星：' + (t.rating.comment || '（无文字评价）'), t.status, t.status);
  save(); toast('评价已保存', 'success'); return true;
}

function requestRework(id, reason) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'pending_review') { toast('仅「待验收」工单可以申请返工', 'error'); return false; }
  if (t.reporterId !== curUser().id) { toast('只能对自己报修的工单申请返工', 'error'); return false; }
  if (t.reworkCount >= REWORK_LIMIT) { toast('返工已达 3 次，请申请管理员介入', 'error'); return false; }
  if (!String(reason || '').trim()) { toast('请填写返工原因', 'error'); return false; }
  const n = t.reworkCount + 1;
  const w = W(t.assigneeId);
  const ok = changeStatus(id, 'reworking', curUser().name, '申请返工（第 ' + n + ' 次）', {
    patch: { reworkCount: n, reworkReason: String(reason).trim(), lastReworkAt: simNow(), assigneeId: t.assigneeId },
    note: '返工原因：' + String(reason).trim() + '；工单重新指派给原维修工 ' + (w ? w.name : '—') + '，等待其重新接手。'
  });
  if (ok) toast('已申请返工（第 ' + n + ' 次），工单退回原维修工', 'warn');
  return ok;
}

function startRework(id) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'reworking') { toast('仅「返工中」工单可以开始返工', 'error'); return false; }
  if (!needAssignee(t)) return false;
  return changeStatus(id, 'processing', curUser().name, '开始返工', {
    note: curUser().name + ' 重新接手返工，工单回到「处理中」。'
  });
}

function requestAdminIntervention(id, reason) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'pending_review') { toast('仅「待验收」工单可以申请管理员介入', 'error'); return false; }
  if (t.reporterId !== curUser().id) { toast('只能对自己报修的工单申请介入', 'error'); return false; }
  if (t.reworkCount < REWORK_LIMIT) { toast('返工未满 3 次，请先使用「申请返工」', 'error'); return false; }
  if (!String(reason || '').trim()) { toast('请填写介入说明', 'error'); return false; }
  return changeStatus(id, 'admin_intervention', curUser().name, '申请管理员介入', {
    patch: { adminRequest: { reason: String(reason).trim(), at: simNow() } },
    note: '已返工 ' + t.reworkCount + ' 次仍未解决，申请调度员介入：' + String(reason).trim()
  });
}

function resolveAdminIntervention(id, decision, note) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'admin_intervention') { toast('该工单不在「管理员介入」状态', 'error'); return false; }
  const map = { reassign: 'processing', complete: 'completed', cancel: 'cancelled' };
  if (!map[decision]) { toast('请选择处理方案', 'error'); return false; }
  const label = { reassign: '重新指派原维修工继续处理', complete: '判定强制完成', cancel: '关闭工单' }[decision];
  return changeStatus(id, map[decision], curUser().name, '调度员处理管理员介入：' + label, {
    patch: decision === 'cancel' ? { cancelReason: String(note || '') } : {},
    note: label + (note ? '。处理说明：' + note : '')
  });
}

function cancelTicket(id, reason) {
  const t = T(id); if (!t) return false;
  if (!String(reason || '').trim()) { toast('请填写取消原因', 'error'); return false; }
  const me = curUser();
  if (me.role === 'student' && t.reporterId !== me.id) { toast('只能取消自己报修的工单', 'error'); return false; }
  if (!(TRANSITIONS[t.status] || []).includes('cancelled')) { toast('当前状态「' + STATUS[t.status] + '」不允许取消', 'error'); return false; }
  return changeStatus(id, 'cancelled', me.name, '取消工单', {
    patch: { cancelReason: String(reason).trim(), cancelledAt: simNow() }, note: String(reason).trim()
  });
}

function requestTransfer(id, toWorkerId, reason) {
  const t = T(id); if (!t) return false;
  if (!['pending_accept', 'processing'].includes(t.status)) { toast('仅「待接单 / 处理中」工单可以发起转派', 'error'); return false; }
  if (!needAssignee(t)) return false;
  if (t.transferPending) { toast('该工单已有待处理的转派请求，请先等待结果', 'error'); return false; }
  const w = W(toWorkerId);
  if (!w) { toast('请选择转派目标维修工', 'error'); return false; }
  if (w.id === t.assigneeId) { toast('不能转派给自己', 'error'); return false; }
  if (!w.onDuty) { toast(w.name + ' 当前离岗，不能接收转派', 'error'); return false; }
  if (!String(reason || '').trim()) { toast('请填写转派原因', 'error'); return false; }
  const from = W(t.assigneeId);
  const r = {
    id: uid('tr'), ticketId: id, fromWorkerId: t.assigneeId, fromName: from ? from.name : '—',
    toWorkerId: w.id, toName: w.name, reason: String(reason).trim(),
    createdAt: simNow(), status: 'pending', resolvedAt: null, resolvedBy: ''
  };
  db.transferRequests.push(r);
  t.transferPending = { requestId: r.id, toWorkerId: w.id, toName: w.name, at: simNow() };
  addTimeline(t, curUser().name, '发起转派申请 → ' + w.name,
    '原因：' + r.reason + '。等待对方同意（2 小时内未处理将自动失败并退回原维修工）。', t.status, t.status);
  save(); toast('转派申请已发出，等待 ' + w.name + ' 同意', 'success'); return true;
}

function resolveTransfer(reqId, agree, actorName) {
  const r = db.transferRequests.find(x => x.id === reqId);
  if (!r) { toast('转派请求不存在', 'error'); return false; }
  if (r.status !== 'pending') { toast('该转派请求已处理，不能重复操作', 'error'); return false; }
  const t = T(r.ticketId);
  if (!t) { toast('关联工单不存在', 'error'); return false; }
  const who = actorName || curUser().name;
  r.status = agree ? 'approved' : 'rejected';
  r.resolvedAt = simNow(); r.resolvedBy = who;

  if (agree) {
    t.transferPending = null;
    if (t.status === 'processing') {
      changeStatus(t.id, 'pending_accept', who, '转派成功：' + r.fromName + ' → ' + r.toName, {
        patch: { assigneeId: r.toWorkerId },
        note: r.toName + ' 同意接手，工单改派给 ' + r.toName + '，等待其接单。'
      });
    } else {
      t.assigneeId = r.toWorkerId;
      addTimeline(t, who, '转派成功：' + r.fromName + ' → ' + r.toName,
        r.toName + ' 同意接手，工单改派给 ' + r.toName + '，等待其接单。', t.status, t.status);
      save();
    }
    toast('转派成功，工单已改派给 ' + r.toName, 'success');
  } else {
    t.assigneeId = r.fromWorkerId;
    t.transferPending = null;
    addTimeline(t, who, '转派失败，退回原维修工',
      r.toName + ' 拒绝转派（或超时未处理）；工单退回原维修工 ' + r.fromName + ' 继续处理。原转派原因：' + r.reason,
      t.status, t.status);
    save();
    toast('转派被拒绝，工单已退回原维修工 ' + r.fromName, 'warn');
  }
  return true;
}

function withdrawTransfer(reqId) {
  const r = db.transferRequests.find(x => x.id === reqId);
  if (!r || r.status !== 'pending') { toast('该请求已处理，无法撤回', 'error'); return false; }
  r.status = 'withdrawn'; r.resolvedAt = simNow(); r.resolvedBy = r.fromName;
  const t = T(r.ticketId);
  if (t) {
    t.transferPending = null;
    addTimeline(t, r.fromName, '撤回转派申请', '发起人主动撤回，工单仍由原维修工 ' + r.fromName + ' 负责。', t.status, t.status);
  }
  save(); toast('转派申请已撤回', 'success'); return true;
}

function manualDispatch(id, workerId, note) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'dispatch_failed') { toast('仅人工池中的「派单失败」工单需要手工派单', 'error'); return false; }
  return dispatchTicket(id, { manualWorkerId: workerId, note: note, actor: curUser().name });
}

function reclaimTicket(id) {
  const t = T(id); if (!t) return false;
  if (t.status !== 'pending_accept') { toast('仅「待接单」工单可以收回重派', 'error'); return false; }
  return changeStatus(id, 'dispatch_failed', curUser().name, '调度员收回重派', {
    patch: { assigneeId: null, dispatchReason: '调度员收回：长时间无人接单，重新进入人工池，等待手工派单' },
    note: '工单由「待接单」收回人工池，原指派已清空。'
  });
}

/** 系统时间推进 1 小时，并结算转派超时与工单超时 */
function fastForward() {
  db.meta.clockOffsetMs = (db.meta.clockOffsetMs || 0) + 3600000;
  const expired = checkTransferTimeout();
  save();
  render();
  const tos = checkAllTimeouts();
  const body =
    '<div class="notice notice-info">系统时间已推进 1 小时，当前 <b>' + fmt(simNow()) + '</b>。</div>' +
    '<div class="section-title">超时工单提醒（' + tos.length + ' 条）</div>' +
    (tos.length
      ? tos.map(x => '<div class="notice notice-danger"><b>' + x.ticket.id + '</b> · ' + STATUS[x.ticket.status] + ' · ' + esc(x.ticket.building) + ' ' + esc(x.ticket.room) + ' · ' + esc(FT(x.ticket.faultTypeId).name) + '<br>' + x.info.rule + '，已超 ' + dur(x.info.minutes) + '，负责人：' + esc(W(x.ticket.assigneeId) ? W(x.ticket.assigneeId).name : '待指派') + '</div>').join('')
      : '<div class="empty"><div class="empty-glyph"></div><div class="empty-title">暂无超时工单</div><p>当前没有工单触发超时提醒。</p></div>') +
    '<div class="section-title">转派请求结算</div>' +
    (expired
      ? '<div class="notice notice-warn">' + expired + ' 条转派请求超过 2 小时未处理，已判定「转派失败」，工单退回原维修工（详见工单时间线）。</div>'
      : '<p class="small muted">本次无转派请求因超时失效；当前仍有 ' + db.transferRequests.filter(r => r.status === 'pending').length + ' 条待处理转派请求。</p>');
  openModal('时间推进结果', body, '<button class="btn btn-primary" data-action="close-modal">知道了</button>', true);
  toast('系统时间已推进 1 小时', 'warn');
}

function resetData() {
  try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
  db = seedDB(); save();
  ui.role = 'student'; ui.view = 'new'; ui.filterStatus = ''; ui.pendingForm = null;
  ui.userId = db.users.find(u => u.role === 'student').id;
  ui.draft = blankDraft();
  render(); toast('数据已重置', 'success');
}

/* =========================================================
   渲染层
   ========================================================= */
function blankDraft() {
  const u = curUser();
  return {
    building: (u && u.building) || BUILDINGS[0], room: (u && u.room) || '',
    faultTypeId: (db.faultTypes[0] || {}).id || '', description: '', images: []
  };
}

function render() { checkTransferTimeout(); renderTop(); renderNav(); renderContent(); }

function renderTop() {
  const tabs = document.getElementById('roleTabs');
  tabs.innerHTML = Object.keys(ROLE).map(k =>
    '<button type="button" class="role-tab ' + (ui.role === k ? 'active' : '') + '" data-action="role" data-role="' + k + '">' + ROLE[k] + '</button>'
  ).join('');

  const sel = document.getElementById('identitySelect');
  sel.innerHTML = db.users.filter(u => u.role === ui.role).map(u => {
    let extra = '';
    if (u.role === 'student') extra = '（' + u.building + ' ' + u.room + '）';
    if (u.role === 'worker') { const w = W(u.workerId); extra = w ? (w.onDuty ? '（在岗）' : '（离岗）') : ''; }
    return '<option value="' + u.id + '" ' + (u.id === ui.userId ? 'selected' : '') + '>' + esc(u.name + extra) + '</option>';
  }).join('');

  document.getElementById('clockBox').innerHTML = '系统时间 <b>' + fmt(simNow()) + '</b>';

  const tos = checkAllTimeouts();
  const pool = db.tickets.filter(t => t.status === 'dispatch_failed').length;
  const trs = db.transferRequests.filter(r => r.status === 'pending').length;
  const open = db.tickets.filter(t => !['completed', 'cancelled'].includes(t.status)).length;
  document.getElementById('statBar').innerHTML =
    '<div class="stat"><b>' + db.tickets.length + '</b><span>工单总数</span></div>' +
    '<div class="stat"><b>' + open + '</b><span>进行中</span></div>' +
    '<div class="stat' + (tos.length ? ' is-alert' : '') + '"><b>' + tos.length + '</b><span>超时</span></div>' +
    '<div class="stat' + (pool ? ' is-alert' : '') + '"><b>' + pool + '</b><span>人工池</span></div>' +
    '<div class="stat"><b>' + trs + '</b><span>转派待处理</span></div>' +
    (tos.length ? '<div class="stat-note">' + tos.length + ' 条工单已超时，列表中已标红</div>' : '');
}

function navDefs() {
  const common = [
    { k: 'all', label: '全部工单' },
    { k: 'materials', label: '材料库存' }
  ];
  if (ui.role === 'student') {
    return [
      { k: 'new', label: '报修登记' },
      { k: 'mine', label: '我的工单', count: db.tickets.filter(t => t.reporterId === curUser().id).length },
      ...common
    ];
  }
  if (ui.role === 'worker') {
    const wid = curWorkerId();
    return [
      { k: 'assigned', label: '派给我的工单', count: db.tickets.filter(t => t.assigneeId === wid && !['completed', 'cancelled'].includes(t.status)).length },
      { k: 'transfers', label: '转派请求', count: db.transferRequests.filter(r => r.status === 'pending' && (r.toWorkerId === wid || r.fromWorkerId === wid)).length },
      ...common
    ];
  }
  return [
    { k: 'board', label: '状态看板' },
    { k: 'all', label: '全部工单', count: db.tickets.length },
    { k: 'pool', label: '人工派单池', count: db.tickets.filter(t => t.status === 'dispatch_failed').length },
    { k: 'timeout', label: '超时工单', count: checkAllTimeouts().length },
    { k: 'transfers', label: '转派请求', count: db.transferRequests.filter(r => r.status === 'pending').length },
    { k: 'materials', label: '材料库存' }
  ];
}

function renderNav() {
  const defs = navDefs();
  if (!defs.some(d => d.k === ui.view)) ui.view = DEFAULT_VIEW[ui.role];
  document.getElementById('sideTitle').textContent = ROLE[ui.role] + '工作台';
  document.getElementById('sideNav').innerHTML = defs.map(d =>
    '<button type="button" class="nav-item ' + (ui.view === d.k ? 'active' : '') + '" data-action="view" data-view="' + d.k + '">' +
    '<span>' + d.label + '</span>' + (d.count != null ? '<span class="nav-count">' + d.count + '</span>' : '') + '</button>'
  ).join('');
  const u = curUser(), w = curWorker();
  const rows = [
    '<div class="st-row"><span>登录账号</span><b>' + esc(u.name) + '</b></div>',
    '<div class="st-row"><span>角色</span><b>' + ROLE[ui.role] + '</b></div>'
  ];
  if (ui.role === 'student') rows.push('<div class="st-row"><span>所在房间</span><b>' + esc(u.building + ' ' + u.room) + '</b></div>');
  if (ui.role === 'worker' && w) {
    rows.push('<div class="st-row"><span>负责楼栋</span><b>' + esc(w.buildings.join('、')) + '</b></div>');
    rows.push('<div class="st-row"><span>在岗状态</span><b>' + (w.onDuty ? '在岗' : '离岗') + '</b></div>');
  }
  if (ui.role === 'dispatcher') rows.push('<div class="st-row"><span>所属部门</span><b>维修调度中心</b></div>');
  rows.push('<div class="st-row"><span>工号</span><b class="mono">' + esc(String(u.id).toUpperCase()) + '</b></div>');
  document.getElementById('sideTip').innerHTML = '<div class="st-title">当前登录</div>' + rows.join('');
}

function renderContent() {
  const host = document.getElementById('content');
  let html = '';
  if (ui.role === 'student' && ui.view === 'new') html = viewNewRepair();
  else if (ui.role === 'dispatcher' && ui.view === 'board') html = viewBoard();
  else if (ui.view === 'pool') html = viewPool();
  else if (ui.view === 'timeout') html = viewTimeout();
  else if (ui.view === 'transfers') html = viewTransfers();
  else if (ui.view === 'materials') html = viewMaterials();
  else html = viewTicketList(ui.view);
  host.innerHTML = html;
}

function pageHead(title, sub, right) {
  return '<div class="page-head"><div><h2>' + title + '</h2><p>' + sub + '</p></div>' + (right || '') + '</div>';
}

function emptyBox(text, title) {
  return '<div class="empty"><div class="empty-glyph"></div><div class="empty-title">' + esc(title || '暂无内容') + '</div><p>' + esc(text) + '</p></div>';
}

/* ---------- 学生：报修登记 ---------- */
function viewNewRepair() {
  const d = ui.draft || (ui.draft = blankDraft());
  const recent = db.tickets.filter(t => t.reporterId === curUser().id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 5);
  const buildingOpts = BUILDINGS.map(b => '<option value="' + b + '" ' + (d.building === b ? 'selected' : '') + '>' + b + '</option>').join('');
  const faultOpts = db.faultTypes.map(f =>
    '<option value="' + f.id + '" ' + (d.faultTypeId === f.id ? 'selected' : '') + '>' + esc(f.name) + '</option>'
  ).join('');
  return pageHead('报修登记', '填写故障信息并提交，系统将自动指派维修人员') +
    '<div class="grid-2">' +
    '<div class="card"><h3>填写报修单</h3><div class="card-sub">带 <span class="req">*</span> 为必填项</div>' +
    '<form id="repairForm" onsubmit="return false">' +
      '<div class="form-row">' +
        '<div class="field"><label>楼栋 <span class="req">*</span></label><select class="select" name="building" data-field="building">' + buildingOpts + '</select></div>' +
        '<div class="field"><label>房间号 <span class="req">*</span></label><input class="input" name="room" data-field="room" placeholder="如 301" value="' + esc(d.room) + '"></div>' +
      '</div>' +
      '<div class="field"><label>故障类型 <span class="req">*</span></label><select class="select" name="faultTypeId" data-field="faultTypeId">' + faultOpts + '</select></div>' +
      '<div class="field"><label>问题描述 <span class="req">*</span></label><textarea class="textarea" name="description" data-field="description" placeholder="请描述故障现象、发生时间与影响范围">' + esc(d.description) + '</textarea></div>' +
      '<div class="field"><label>现场图片</label>' +
        '<div class="upload-box"><p>上传故障现场照片</p><div class="hint">支持 JPG、PNG，最多 3 张，便于维修人员提前判断</div>' +
        '<input type="file" id="photoInput" accept="image/*" multiple hidden>' +
        '<button type="button" class="btn btn-sm btn-primary upload-btn" data-action="pick-photo">选择图片</button></div>' +
        '<div class="preview-row" id="photoPreview">' + draftPreviewHTML() + '</div>' +
      '</div>' +
      '<div class="form-actions"><button type="button" class="btn btn-primary btn-block" data-action="submit-repair">提交报修</button></div>' +
    '</form></div>' +
    '<div>' +
      '<div class="card"><h3>最近报修</h3><div class="card-sub">' + esc(curUser().name) + ' · 最近 5 条记录</div>' +
        (recent.length
          ? '<div class="recent-list">' + recent.map(t =>
              '<button type="button" class="recent-item" data-action="detail" data-id="' + t.id + '">' +
                '<span class="mono">' + t.id + '</span>' +
                '<span class="recent-name">' + esc(FT(t.faultTypeId) ? FT(t.faultTypeId).name : '—') + '</span>' +
                '<span class="badge ' + t.status + '">' + STATUS[t.status] + '</span>' +
                '<span class="recent-time">' + fmt(t.createdAt) + '</span>' +
              '</button>').join('') + '</div>'
          : emptyBox('暂无报修记录', '暂无记录')) +
      '</div>' +
      '<div class="card"><h3>服务信息</h3><div class="card-sub">学生公寓维修服务</div>' +
        '<div class="info-list">' +
          '<div class="info-row"><span>服务时间</span><b>08:00 – 22:00</b></div>' +
          '<div class="info-row"><span>受理范围</span><b>1号楼 / 2号楼 / 3号楼</b></div>' +
          '<div class="info-row"><span>接单时限</span><b>40 分钟</b></div>' +
          '<div class="info-row"><span>维修时限</span><b>24 小时</b></div>' +
        '</div>' +
      '</div>' +
    '</div></div>';
}

function draftPreviewHTML() {
  const imgs = (ui.draft && ui.draft.images) || [];
  if (!imgs.length) return '<p class="small muted" style="width:100%;margin:0">尚未选择图片。</p>';
  return imgs.map((src, i) =>
    '<div class="preview-item"><img src="' + src + '" alt="现场图片 ' + (i + 1) + '"><button type="button" class="preview-del" data-action="remove-draft-image" data-index="' + i + '" title="移除">×</button></div>'
  ).join('');
}
function renderPhotoPreview() {
  const el = document.getElementById('photoPreview');
  if (el) el.innerHTML = draftPreviewHTML();
}

/* ---------- 工单卡片与操作按钮 ---------- */
function actionButtons(t) {
  const out = [];
  const me = curUser(), wid = curWorkerId();
  const isMineReport = t.reporterId === me.id;
  const isMyJob = wid && t.assigneeId === wid;
  const B = (kind, label, cls) => '<button type="button" class="btn btn-sm ' + (cls || 'btn-ghost') + '" data-action="open-form" data-kind="' + kind + '" data-id="' + t.id + '">' + label + '</button>';

  if (ui.role === 'student' && isMineReport) {
    if (t.status === 'pending_review') {
      if (t.reworkCount >= REWORK_LIMIT) {
        out.push(B('admin-help', '申请管理员介入', 'btn-danger'));
        out.push('<span class="small muted">已返工 3 次，需申请管理员介入</span>');
      } else {
        out.push(B('confirm-complete', '确认完成并评价', 'btn-primary'));
        out.push(B('request-rework', '申请返工', 'btn-warn'));
      }
    } else if (t.status === 'completed' && !t.rating) {
      out.push(B('rate', '补充评价', 'btn-primary'));
    } else if (t.status === 'completed' && t.rating) {
      out.push(B('rate', '修改评价'));
    }
    if ((TRANSITIONS[t.status] || []).includes('cancelled')) out.push(B('cancel', '取消报修', 'btn-danger'));
  }

  if (ui.role === 'worker' && isMyJob) {
    if (t.status === 'pending_accept') {
      out.push('<button type="button" class="btn btn-sm btn-primary" data-action="form-submit" data-kind="accept" data-id="' + t.id + '">接单</button>');
      out.push(B('transfer', '转派', 'btn-warn'));
    } else if (t.status === 'processing') {
      out.push(B('add-progress', '记录处理过程', 'btn-primary'));
      out.push(B('submit-result', '提交维修结果', 'btn-success'));
      out.push(B('suspend', '维修中断', 'btn-warn'));
      out.push(B('transfer', '转派'));
    } else if (t.status === 'suspended') {
      out.push('<button type="button" class="btn btn-sm btn-primary" data-action="form-submit" data-kind="resume" data-id="' + t.id + '">恢复维修</button>');
    } else if (t.status === 'reworking') {
      out.push('<button type="button" class="btn btn-sm btn-primary" data-action="form-submit" data-kind="start-rework" data-id="' + t.id + '">开始返工</button>');
    }
  }

  if (ui.role === 'dispatcher') {
    if (t.status === 'dispatch_failed') out.push(B('manual-dispatch', '手工派单', 'btn-primary'));
    if (t.status === 'pending_accept' && checkTimeout(t).timeout) {
      out.push('<button type="button" class="btn btn-sm btn-warn" data-action="reclaim" data-id="' + t.id + '">收回重派</button>');
    }
    if (t.status === 'admin_intervention') out.push(B('resolve-admin', '处理介入', 'btn-danger'));
    if ((TRANSITIONS[t.status] || []).includes('cancelled')) out.push(B('cancel', '取消工单', 'btn-danger'));
  }
  return out;
}

function ticketCard(t) {
  const to = checkTimeout(t);
  const ft = FT(t.faultTypeId), reporter = U(t.reporterId), w = W(t.assigneeId);
  const acts = actionButtons(t);
  return '<div class="ticket-card ' + (to.timeout ? 'is-timeout' : '') + '" style="border-left-color:' + STATUS_COLOR[t.status] + '">' +
    '<div class="tc-head"><span class="tc-id">' + t.id + '</span><div class="tc-badges">' +
      '<span class="badge ' + t.status + '">' + STATUS[t.status] + '</span>' +
      (to.timeout ? '<span class="badge badge-red">已超时</span>' : '') +
      (t.reworkCount ? '<span class="badge badge-soft">返工 ' + t.reworkCount + ' 次</span>' : '') +
      (t.transferPending ? '<span class="badge badge-soft">转派待确认</span>' : '') +
    '</div></div>' +
    '<div class="tc-title">' + esc(ft ? ft.name : '未知故障') + ' · ' + esc(t.building) + ' ' + esc(t.room) + '</div>' +
    '<div class="tc-meta">' +
      '<span>报修人：<b>' + esc(reporter ? reporter.name : '—') + '</b></span>' +
      '<span>负责人：<b>' + esc(w ? w.name : '待指派') + '</b></span>' +
      '<span>所需技能：<b>' + esc(ft ? ft.skill : '—') + '</b></span>' +
      '<span>提交时间：<b>' + fmt(t.createdAt) + '</b></span>' +
    '</div>' +
    '<div class="tc-desc">' + esc(t.description) + '</div>' +
    (t.diffNote ? '<div class="notice notice-info" style="margin:0">差异说明：' + esc(t.diffNote) + '</div>' : '') +
    (t.dispatchReason ? '<div class="tc-reason ' + (t.status === 'dispatch_failed' ? 'fail' : '') + '"><span class="tc-reason-tag">' + (t.status === 'dispatch_failed' ? '失败原因' : '派单依据') + '</span>' + esc(t.dispatchReason) + '</div>' : '') +
    (to.timeout ? '<div class="tc-timeout">' + to.rule + '，已超 ' + dur(to.minutes) + '，请尽快处理</div>' : '') +
    (t.suspendReason ? '<div class="notice notice-warn" style="margin:0"><b>中断原因</b>　' + esc(t.suspendReason) + '</div>' : '') +
    (t.adminRequest ? '<div class="notice notice-danger" style="margin:0">介入诉求：' + esc(t.adminRequest.reason) + '</div>' : '') +
    '<div class="tc-foot">' + acts.slice(0, 3).join('') +
      '<button type="button" class="btn btn-sm btn-ghost" data-action="detail" data-id="' + t.id + '">查看详情 / 时间线</button>' +
      '<span class="tc-time">' + fmt(t.createdAt) + '</span>' +
    '</div></div>';
}

function miniCard(t) {
  const to = checkTimeout(t);
  const ft = FT(t.faultTypeId), reporter = U(t.reporterId), w = W(t.assigneeId);
  return '<div class="ticket-card ' + (to.timeout ? 'is-timeout' : '') + '" style="border-left-color:' + STATUS_COLOR[t.status] + '">' +
    '<div class="tc-head"><span class="tc-id">' + t.id + '</span>' + (to.timeout ? '<span class="badge badge-red">超时</span>' : '') + '</div>' +
    '<div class="tc-title" style="font-size:13.5px">' + esc(ft ? ft.name : '—') + '</div>' +
    '<div class="small muted">' + esc(t.building) + ' ' + esc(t.room) + ' · ' + esc(reporter ? reporter.name : '—') + '</div>' +
    '<div class="small">负责人：<b>' + esc(w ? w.name : '待指派') + '</b>' + (t.reworkCount ? ' · 返工 ' + t.reworkCount + ' 次' : '') + '</div>' +
    '<div class="tc-foot"><button type="button" class="btn btn-sm btn-ghost" data-action="detail" data-id="' + t.id + '">详情</button>' +
    '<span class="tc-time">' + fmt(t.createdAt) + '</span></div></div>';
}

function viewTicketList(scope) {
  let list = db.tickets.slice();
  let title = '全部工单', sub = '按提交时间排序，点击卡片查看完整时间线';
  if (scope === 'mine') {
    list = list.filter(t => t.reporterId === curUser().id);
    title = '我的工单'; sub = esc(curUser().name) + ' 提交的报修记录，共 ' + list.length + ' 条';
  } else if (scope === 'assigned') {
    const wid = curWorkerId();
    list = list.filter(t => t.assigneeId === wid);
    title = '派给我的工单'; sub = '负责人：' + esc(curUser().name) + ' · 共 ' + list.length + ' 条工单';
  }
  if (ui.filterStatus) list = list.filter(t => t.status === ui.filterStatus);
  list.sort((a, b) => {
    const ta = checkTimeout(a).timeout ? 1 : 0, tb = checkTimeout(b).timeout ? 1 : 0;
    return tb - ta || b.createdAt - a.createdAt;
  });

  const filter = '<select class="select select-compact" id="statusFilter">' +
    '<option value="">全部状态</option>' +
    Object.keys(STATUS).map(k => '<option value="' + k + '" ' + (ui.filterStatus === k ? 'selected' : '') + '>' + STATUS[k] + '</option>').join('') +
    '</select>';
  return pageHead(title, sub, filter) +
    (list.length
      ? '<div class="grid">' + list.map(ticketCard).join('') + '</div>'
      : emptyBox(ui.filterStatus ? '没有符合当前筛选条件的工单。' : '暂无工单记录。', ui.filterStatus ? '没有符合筛选的工单' : '暂无工单'));
}

function viewBoard() {
  const keys = Object.keys(STATUS);
  const cols = keys.map(k => {
    const list = db.tickets.filter(t => t.status === k).sort((a, b) => b.createdAt - a.createdAt);
    return '<div class="board-col"><h4><span>' + STATUS[k] + '</span><span class="col-count">' + list.length + '</span></h4>' +
      (list.length ? list.map(miniCard).join('') : '<div class="board-empty">暂无工单</div>') + '</div>';
  }).join('');
  return pageHead('状态看板', '按状态汇总全部工单，点击卡片查看时间线') +
    '<div class="board">' + cols + '</div>';
}

function viewPool() {
  const list = db.tickets.filter(t => t.status === 'dispatch_failed').sort((a, b) => b.createdAt - a.createdAt);
  const workerRows = db.workers.map(w =>
    '<tr><td><b>' + esc(w.name) + '</b></td><td>' + (w.onDuty ? '在岗' : '<span class="out">离岗</span>') + '</td>' +
    '<td>' + esc(w.skills.join('、')) + '</td><td>' + esc(w.buildings.join('、')) + '</td>' +
    '<td class="num">' + workerLoad(w.id) + '</td></tr>'
  ).join('');
  return pageHead('人工派单池', '自动派单失败或被收回的工单，等待手工指派') +
    '<div class="card"><h3>维修工在岗与负载</h3><div class="card-sub">维修工实时在岗状态与在手工单数</div>' +
    '<table class="table"><thead><tr><th>维修工</th><th>状态</th><th>技能</th><th>负责楼栋</th><th class="num">在手工单</th></tr></thead><tbody>' + workerRows + '</tbody></table></div>' +
    (list.length
      ? '<div class="grid">' + list.map(ticketCard).join('') + '</div>'
      : emptyBox('当前没有待手工指派的工单。', '人工池是空的'));
}

function viewTimeout() {
  const list = checkAllTimeouts();
  const rows = list.map(x =>
    '<tr><td class="mono">' + x.ticket.id + '</td><td>' + esc(x.ticket.building) + ' ' + esc(x.ticket.room) + '</td>' +
    '<td>' + esc(FT(x.ticket.faultTypeId).name) + '</td><td><span class="badge ' + x.ticket.status + '">' + STATUS[x.ticket.status] + '</span></td>' +
    '<td>' + esc(W(x.ticket.assigneeId) ? W(x.ticket.assigneeId).name : '待指派') + '</td>' +
    '<td class="out">' + x.info.rule + '，已超 ' + dur(x.info.minutes) + '</td>' +
    '<td>' + (x.ticket.status === 'pending_accept' ? '<button type="button" class="btn btn-sm btn-warn" data-action="reclaim" data-id="' + x.ticket.id + '">收回重派</button>' : '<button type="button" class="btn btn-sm btn-ghost" data-action="detail" data-id="' + x.ticket.id + '">查看</button>') + '</td></tr>'
  ).join('');
  return pageHead('超时工单', '接单或处理超时的工单，可在此收回重派') +
    (list.length
      ? '<div class="card"><table class="table"><thead><tr><th>工单号</th><th>位置</th><th>故障类型</th><th>状态</th><th>负责人</th><th>超时情况</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : emptyBox('当前没有超时工单。', '当前没有超时工单'));
}

function viewTransfers() {
  const pending = db.transferRequests.filter(r => r.status === 'pending');
  const history = db.transferRequests.filter(r => r.status !== 'pending').sort((a, b) => (b.resolvedAt || b.createdAt) - (a.resolvedAt || a.createdAt));
  const wid = curWorkerId();
  const statusLabel = { approved: '已同意', rejected: '已拒绝', expired: '超时失败', withdrawn: '已撤回', pending: '待处理' };
  const card = (r, isPending) => {
    const t = T(r.ticketId);
    const canResolve = ui.role === 'dispatcher' || (ui.role === 'worker' && r.toWorkerId === wid);
    const canWithdraw = ui.role === 'worker' && r.fromWorkerId === wid;
    return '<div class="ticket-card" style="border-left-color:#d97706">' +
      '<div class="tc-head"><span class="tc-id">' + esc(r.ticketId) + '</span><span class="badge ' + (isPending ? 'pending_accept' : 'badge-soft') + '">' + statusLabel[r.status] + '</span></div>' +
      '<div class="tc-title">' + esc(r.fromName) + ' → ' + esc(r.toName) + '</div>' +
      '<div class="tc-meta"><span>发起时间：<b>' + fmt(r.createdAt) + '</b></span><span>有效期：<b>2 小时内处理</b></span>' +
      '<span>工单状态：<b>' + (t ? STATUS[t.status] : '—') + '</b></span><span>处理结果：<b>' + esc(r.resolvedBy || '—') + '</b></span></div>' +
      '<div class="tc-desc">' + (t ? esc(FT(t.faultTypeId).name) + ' · ' + esc(t.building) + ' ' + esc(t.room) + '　' : '') + '转派原因：' + esc(r.reason) + '</div>' +
      '<div class="tc-foot">' +
        (isPending && canResolve ? '<button type="button" class="btn btn-sm btn-success" data-action="resolve-transfer" data-req="' + r.id + '" data-agree="1">同意转派</button>' : '') +
        (isPending && canResolve ? '<button type="button" class="btn btn-sm btn-danger" data-action="resolve-transfer" data-req="' + r.id + '" data-agree="0">拒绝（退回原维修工）</button>' : '') +
        (isPending && canWithdraw ? '<button type="button" class="btn btn-sm btn-warn" data-action="withdraw-transfer" data-req="' + r.id + '">撤回申请</button>' : '') +
        (isPending && !canResolve && !canWithdraw ? '<span class="small muted">等待 ' + esc(r.toName) + ' 处理，或由调度员代为处理</span>' : '') +
        '<button type="button" class="btn btn-sm btn-ghost" data-action="detail" data-id="' + esc(r.ticketId) + '">查看工单</button>' +
      '</div></div>';
  };
  return pageHead('转派请求', '待确认与已处理的转派申请') +
    '<div class="section-title">待处理（' + pending.length + '）</div>' +
    (pending.length ? '<div class="grid">' + pending.map(r => card(r, true)).join('') + '</div>' : emptyBox('暂无待处理的转派申请。', '暂无待处理请求')) +
    '<div class="section-title">历史记录（' + history.length + '）</div>' +
    (history.length ? '<div class="grid">' + history.map(r => card(r, false)).join('') + '</div>' : emptyBox('还没有已处理的转派记录。', '暂无历史记录'));
}

function viewMaterials() {
  const rows = db.materials.map(m =>
    '<tr><td><b>' + esc(m.name) + '</b></td><td class="num">' + m.id + '</td><td class="num ' + (m.stock <= 0 ? 'out' : '') + '">' + m.stock + (m.stock <= 0 ? '（缺货）' : '') + '</td></tr>'
  ).join('');
  return pageHead('材料库存', '维修材料当前库存，提交维修结果后自动扣减') +
    '<div class="card"><table class="table"><thead><tr><th>材料名称</th><th class="num">编号</th><th class="num">当前库存</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}

/* ---------- 工单详情弹窗 ---------- */
function starsStatic(n) {
  let s = '';
  for (let i = 1; i <= 5; i++) s += '<span class="' + (i <= n ? '' : 'off') + '">★</span>';
  return '<span class="stars-static">' + s + '</span>';
}

function openDetail(id) {
  const t = T(id);
  if (!t) { toast('工单不存在', 'error'); return; }
  const ft = FT(t.faultTypeId), reporter = U(t.reporterId), w = W(t.assigneeId);
  const to = checkTimeout(t);
  const timeline = (t.timeline || []).slice().sort((a, b) => b.at - a.at).map(x =>
    '<div class="tl-item"><div class="tl-top"><span class="tl-action">' + esc(x.action) + '</span>' +
      '<span class="chip">' + esc(x.actor) + '</span>' +
      (x.from && x.to && x.from !== x.to ? '<span class="chip">' + esc(STATUS[x.from] || x.from) + ' → ' + esc(STATUS[x.to] || x.to) + '</span>' : '<span class="chip">状态保持 ' + esc(STATUS[t.status]) + '</span>') +
      '<span class="tl-time">' + fmt(x.at) + '</span></div>' +
      (x.note ? '<div class="tl-note">' + esc(x.note) + '</div>' : '') + '</div>'
  ).join('');

  const body =
    (to.timeout ? '<div class="notice notice-danger">' + to.rule + '，已超 ' + dur(to.minutes) + '，请尽快处理。</div>' : '') +
    '<div class="section-title">基本信息</div>' +
    '<div class="detail-grid">' +
      '<div class="detail-item"><div class="k">工单号</div><div class="v mono">' + t.id + '</div></div>' +
      '<div class="detail-item"><div class="k">当前状态</div><div class="v"><span class="badge ' + t.status + '">' + STATUS[t.status] + '</span></div></div>' +
      '<div class="detail-item"><div class="k">位置</div><div class="v">' + esc(t.building) + ' ' + esc(t.room) + '</div></div>' +
      '<div class="detail-item"><div class="k">故障类型 / 技能</div><div class="v">' + esc(ft ? ft.name : '—') + ' / ' + esc(ft ? ft.skill : '—') + '</div></div>' +
      '<div class="detail-item"><div class="k">报修人</div><div class="v">' + esc(reporter ? reporter.name : '—') + '</div></div>' +
      '<div class="detail-item"><div class="k">负责人</div><div class="v">' + esc(w ? w.name : '待指派') + '</div></div>' +
      '<div class="detail-item"><div class="k">提交时间</div><div class="v">' + fmt(t.createdAt) + '</div></div>' +
      '<div class="detail-item"><div class="k">返工次数</div><div class="v">' + t.reworkCount + ' 次</div></div>' +
    '</div>' +
    '<div class="section-title">问题描述</div><div class="kv-block">' + esc(t.description) + '</div>' +
    (t.diffNote ? '<div class="notice notice-info" style="margin-top:10px">差异说明：' + esc(t.diffNote) + '</div>' : '') +
    (t.images && t.images.length ? '<div class="section-title">现场图片（点击放大）</div><div class="thumb-row">' +
      t.images.map(src => '<img src="' + src + '" alt="现场图片" data-action="zoom" data-src="' + src + '">').join('') + '</div>' : '') +
    (t.dispatchReason ? '<div class="section-title">派单依据</div><div class="notice ' + (t.status === 'dispatch_failed' ? 'notice-danger' : 'notice-teal') + '">' + esc(t.dispatchReason) + '</div>' : '') +
    (t.suspendReason ? '<div class="section-title">维修中断</div><div class="notice notice-warn">' + esc(t.suspendReason) + '</div>' : '') +
    (t.transferPending ? '<div class="section-title">转派</div><div class="notice notice-warn">存在待确认的转派申请：' + esc(W(t.assigneeId) ? W(t.assigneeId).name : '原维修工') + ' → ' + esc(t.transferPending.toName) + '</div>' : '') +
    (t.result ? '<div class="section-title">维修结果</div><div class="kv-block">' + esc(t.result) + '</div>' : '') +
    (t.materialsUsed && t.materialsUsed.length ? '<div class="section-title">所用材料</div><div>' + t.materialsUsed.map(u => '<span class="chip">' + esc(u.name) + ' ×' + u.qty + '</span>').join('') + '</div>' : '') +
    (t.rating ? '<div class="section-title">学生评价</div><div class="kv-block">' + starsStatic(t.rating.stars) + '　' + esc(t.rating.comment || '（无文字评价）') + '</div>' : '') +
    (t.cancelReason ? '<div class="section-title">取消原因</div><div class="kv-block">' + esc(t.cancelReason) + '</div>' : '') +
    (t.adminRequest ? '<div class="section-title">管理员介入诉求</div><div class="kv-block">' + esc(t.adminRequest.reason) + '</div>' : '') +
    (t.linkedReports && t.linkedReports.length ? '<div class="section-title">关联的重复报修（' + t.linkedReports.length + '）</div>' + t.linkedReports.map(x =>
      '<div class="notice notice-info">' + fmt(x.at) + ' · ' + esc(x.by) + '：' + esc(x.description) + '</div>').join('') : '') +
    '<div class="section-title">时间线（倒序，共 ' + (t.timeline || []).length + ' 条）</div>' +
    (timeline ? '<div class="timeline">' + timeline + '</div>' : emptyBox('暂无时间线记录。', '时间线为空'));

  const acts = actionButtons(t);
  const foot = (acts.length ? acts.join('') : '<span class="small muted">当前身份对该工单暂无可执行操作</span>') +
    '<button type="button" class="btn btn-ghost" data-action="close-modal">关闭</button>';
  openModal('工单详情 · ' + t.id, body, foot, true);
}

/* ---------- 通用弹窗 / Toast ---------- */
function openModal(title, body, foot, wide) {
  const host = document.getElementById('modalHost');
  host.innerHTML = '<div class="modal-mask" id="modalMask"><div class="modal ' + (wide ? 'wide' : '') + '">' +
    '<div class="modal-head"><div><h3>' + title + '</h3><p>后勤服务中心 · 工单管理</p></div>' +
    '<button type="button" class="modal-close" data-action="close-modal" title="关闭">×</button></div>' +
    '<div class="modal-body">' + body + '</div>' +
    (foot ? '<div class="modal-foot">' + foot + '</div>' : '') + '</div></div>';
}
function closeModal() { const h = document.getElementById('modalHost'); if (h) h.innerHTML = ''; }

function toast(msg, type) {
  const host = document.getElementById('toastHost');
  if (!host || !host.appendChild) return;
  const d = document.createElement('div');
  d.className = 'toast ' + (type || 'info');
  d.textContent = msg;
  host.appendChild(d);
  setTimeout(function () { if (d.remove) d.remove(); else if (d.parentNode) d.parentNode.removeChild(d); }, 3800);
}

/* ---------- 操作表单 ---------- */
function starPickerHTML(defaultStar) {
  const n = Number(defaultStar) || 5;
  let stars = '';
  for (let i = 1; i <= 5; i++) stars += '<button type="button" class="star ' + (i <= n ? 'on' : '') + '" data-action="star" data-value="' + i + '">★</button>';
  return '<div class="star-picker" id="starPicker"><input type="hidden" name="stars" id="starValue" value="' + n + '">' + stars +
    '<span class="star-caption" id="starCaption">' + n + ' 星</span></div>';
}
function setStars(n) {
  const box = document.getElementById('starPicker');
  if (!box) return;
  const input = document.getElementById('starValue');
  if (input) input.value = n;
  box.querySelectorAll('.star').forEach(s => s.classList.toggle('on', Number(s.dataset.value) <= n));
  const cap = document.getElementById('starCaption');
  if (cap) cap.textContent = n + ' 星';
}

function workerOptions(t, mode) {
  const ft = FT(t.faultTypeId);
  return db.workers.map(w => {
    const skill = w.skills.includes(ft.skill) ? '技能匹配' : '技能不符';
    const bld = w.buildings.includes(t.building) ? '覆盖楼栋' : '不覆盖楼栋';
    const dis = (!w.onDuty || (mode === 'transfer' && w.id === t.assigneeId)) ? ' disabled' : '';
    const tag = !w.onDuty ? '【离岗】' : '';
    return '<option value="' + w.id + '"' + dis + '>' + esc(tag + w.name + '（' + skill + ' · ' + bld + ' · 在手 ' + workerLoad(w.id) + ' 单 · ' + w.skills.join('/') + '）') + '</option>';
  }).join('');
}

function materialPickerHTML() {
  return db.materials.map(m =>
    '<div class="check-line ' + (m.stock <= 0 ? 'out' : '') + '">' +
      '<input type="checkbox" id="mat_' + m.id + '" name="mat_' + m.id + '" value="1"' + (m.stock <= 0 ? ' disabled' : '') + '>' +
      '<label for="mat_' + m.id + '">' + esc(m.name) + '</label>' +
      '<span class="stock">库存 ' + m.stock + '</span>' +
      '<input class="input qty" type="number" min="1" max="' + Math.max(1, m.stock) + '" name="qty_' + m.id + '" value="1"' + (m.stock <= 0 ? ' disabled' : '') + '>' +
    '</div>'
  ).join('');
}

function openForm(kind, id) {
  const t = T(id);
  if (!t) { toast('工单不存在', 'error'); return; }
  ui.formFromDetail = id;
  let title = '', body = '', btn = '确认提交';
  const F = (inner) => '<form id="modalForm" onsubmit="return false">' + inner + '</form>';
  const field = (label, inner, hint) => '<div class="field"><label>' + label + '</label>' + inner + (hint ? '<div class="field-hint">' + hint + '</div>' : '') + '</div>';

  switch (kind) {
    case 'accept': return; // 接单无需表单，直接执行
    case 'resume': return;
    case 'start-rework': return;
    case 'cancel':
      title = '取消工单 · ' + t.id;
      body = F('<div class="notice notice-warn">取消后工单进入「已取消」终态，不可再流转。</div>' +
        field('取消原因 <span class="req">*</span>', '<textarea class="textarea" name="reason" placeholder="请说明取消原因"></textarea>'));
      btn = '确认取消';
      break;
    case 'transfer':
      title = '发起转派 · ' + t.id;
      body = F('<div class="notice notice-info">转派申请需对方确认；拒绝或超时未处理时，工单退回原维修工。</div>' +
        field('转派给 <span class="req">*</span>', '<select class="select" name="toWorkerId"><option value="">请选择在岗维修工</option>' + workerOptions(t, 'transfer') + '</select>', '离岗维修工不可选；已自动排除自己') +
        field('转派原因 <span class="req">*</span>', '<textarea class="textarea" name="reason" placeholder="如：手上工单过多 / 需要他人技能协助"></textarea>'));
      btn = '发出转派申请';
      break;
    case 'add-progress':
      title = '记录处理过程 · ' + t.id;
      body = F(field('本次进展 <span class="req">*</span>', '<textarea class="textarea" name="text" placeholder="如：已上门检测，判断为阀芯老化，准备更换"></textarea>'));
      btn = '保存进展';
      break;
    case 'suspend':
      title = '维修中断（挂起） · ' + t.id;
      body = F('<div class="notice notice-warn">挂起期间暂停计时，可随时恢复维修。</div>' +
        field('中断原因 <span class="req">*</span>', '<select class="select" name="reason"><option value="缺料">缺料</option><option value="需备件">需备件</option><option value="需学生配合">需学生配合</option></select>') +
        field('补充说明', '<textarea class="textarea" name="note" placeholder="如：需等仓管补充阀芯，预计明天到货"></textarea>'));
      btn = '确认挂起';
      break;
    case 'submit-result':
      title = '提交维修结果 · ' + t.id;
      body = F(field('处理结果 <span class="req">*</span>', '<textarea class="textarea" name="result" placeholder="请描述处理方式与结果，便于学生验收"></textarea>') +
        '<div class="field"><label>所用材料（勾选后填写数量）</label>' + materialPickerHTML() +
        '<div class="field-hint">提交后自动扣减库存。</div></div>');
      btn = '提交结果，转待验收';
      break;
    case 'confirm-complete':
      title = '确认完成并评价 · ' + t.id;
      body = F('<div class="notice notice-teal">确认后工单将关闭，评价记入工单档案。</div>' +
        field('星级评价 <span class="req">*</span>', starPickerHTML(t.rating ? t.rating.stars : 5)) +
        field('文字评价', '<textarea class="textarea" name="comment" placeholder="说说这次维修体验">' + esc(t.rating ? t.rating.comment : '') + '</textarea>'));
      btn = '确认完成';
      break;
    case 'rate':
      title = '评价工单 · ' + t.id;
      body = F(field('星级评价 <span class="req">*</span>', starPickerHTML(t.rating ? t.rating.stars : 5)) +
        field('文字评价', '<textarea class="textarea" name="comment" placeholder="说说这次维修体验">' + esc(t.rating ? t.rating.comment : '') + '</textarea>'));
      btn = '保存评价';
      break;
    case 'request-rework':
      title = '申请返工 · ' + t.id;
      body = F('<div class="notice notice-warn">当前已返工 <b>' + t.reworkCount + '</b> 次，提交后将重新指派给原维修工 ' + esc(W(t.assigneeId) ? W(t.assigneeId).name : '—') + '。</div>' +
        field('返工原因 <span class="req">*</span>', '<textarea class="textarea" name="reason" placeholder="请说明哪里没有修好"></textarea>'));
      btn = '提交返工申请';
      break;
    case 'admin-help':
      title = '申请管理员介入 · ' + t.id;
      body = F('<div class="notice notice-danger">该工单已返工 ' + t.reworkCount + ' 次，需由调度员介入处理。</div>' +
        field('介入说明 <span class="req">*</span>', '<textarea class="textarea" name="reason" placeholder="请描述反复未解决的问题与期望处理方式"></textarea>'));
      btn = '提交介入申请';
      break;
    case 'resolve-admin':
      title = '处理管理员介入 · ' + t.id;
      body = F('<div class="notice notice-danger">学生诉求：' + esc(t.adminRequest ? t.adminRequest.reason : '—') + '</div>' +
        field('处理方案 <span class="req">*</span>', '<select class="select" name="decision"><option value="reassign">重新指派原维修工继续处理</option><option value="complete">判定强制完成</option><option value="cancel">关闭工单</option></select>') +
        field('处理说明', '<textarea class="textarea" name="note" placeholder="记录调度结论"></textarea>'));
      btn = '提交处理结论';
      break;
    case 'manual-dispatch':
      title = '手工派单 · ' + t.id;
      body = F('<div class="notice notice-danger">自动派单失败原因：' + esc(t.dispatchReason) + '</div>' +
        field('指派给 <span class="req">*</span>', '<select class="select" name="workerId"><option value="">请选择在岗维修工</option>' + workerOptions(t, 'manual') + '</select>', '技能或楼栋不匹配时仍可指派，将在派单依据中标注') +
        field('派单备注', '<input class="input" name="note" placeholder="如：临时协调隔壁楼栋师傅支援">'));
      btn = '确认派单';
      break;
    default:
      toast('未知表单类型：' + kind, 'error'); return;
  }
  openModal(title, body,
    '<button type="button" class="btn btn-ghost" data-action="close-modal">取消</button>' +
    '<button type="button" class="btn btn-primary" data-action="form-submit" data-kind="' + kind + '" data-id="' + id + '">' + btn + '</button>', false);
}

function afterAction(id) {
  closeModal(); render();
  if (id && T(id)) openDetail(id);
}

function handleFormSubmit(kind, id) {
  // 无表单的即时操作
  if (kind === 'accept') { if (acceptTicket(id)) afterAction(id); return; }
  if (kind === 'resume') { if (resumeTicket(id)) afterAction(id); return; }
  if (kind === 'start-rework') { if (startRework(id)) afterAction(id); return; }

  const form = document.getElementById('modalForm');
  if (!form) { toast('表单不存在', 'error'); return; }
  const fd = new FormData(form);
  const v = n => (fd.get(n) == null ? '' : String(fd.get(n)).trim());
  let ok = false;
  switch (kind) {
    case 'cancel': ok = cancelTicket(id, v('reason')); break;
    case 'transfer': ok = requestTransfer(id, v('toWorkerId'), v('reason')); break;
    case 'add-progress': ok = addProgress(id, v('text')); break;
    case 'suspend': ok = suspendTicket(id, v('reason'), v('note')); break;
    case 'submit-result': {
      const used = [];
      db.materials.forEach(m => {
        if (fd.get('mat_' + m.id)) {
          const q = parseInt(fd.get('qty_' + m.id) || '0', 10);
          if (q > 0) used.push({ materialId: m.id, name: m.name, qty: q });
        }
      });
      ok = submitResult(id, v('result'), used);
      break;
    }
    case 'confirm-complete': ok = confirmComplete(id, v('stars'), v('comment')); break;
    case 'rate': ok = rateTicket(id, v('stars'), v('comment')); break;
    case 'request-rework': ok = requestRework(id, v('reason')); break;
    case 'admin-help': ok = requestAdminIntervention(id, v('reason')); break;
    case 'resolve-admin': ok = resolveAdminIntervention(id, v('decision'), v('note')); break;
    case 'manual-dispatch': ok = manualDispatch(id, v('workerId'), v('note')); break;
    default: toast('未知提交类型：' + kind, 'error'); return;
  }
  if (ok) afterAction(id);
}

/* ---------- 学生提交报修 / 重复报修弹窗 ---------- */
function doSubmitRepair() {
  const form = document.getElementById('repairForm');
  if (!form) { toast('报修表单不存在', 'error'); return; }
  const fd = new FormData(form);
  const payload = {
    building: String(fd.get('building') || '').trim(),
    room: String(fd.get('room') || '').trim(),
    faultTypeId: String(fd.get('faultTypeId') || '').trim(),
    description: String(fd.get('description') || '').trim(),
    images: (ui.draft && ui.draft.images || []).slice()
  };
  if (!payload.building || !payload.room || !payload.faultTypeId || !payload.description) {
    toast('请完整填写楼栋、房间号、故障类型和问题描述', 'error'); return;
  }
  const res = submitRepair(payload);
  if (!res) return;
  if (res.duplicate) { ui.pendingForm = payload; openDuplicateModal(res.duplicate); return; }
  ui.draft = blankDraft();
  render();
  openDetail(res.ticket.id);
}

function openDuplicateModal(dup) {
  const cards = dup.map(t =>
    '<div class="notice notice-info"><b class="mono">' + t.id + '</b> · ' + STATUS[t.status] +
    ' · 负责人：' + esc(W(t.assigneeId) ? W(t.assigneeId).name : '待指派') + '<br>' +
    '提交于 ' + fmt(t.createdAt) + '　' + esc(t.building) + ' ' + esc(t.room) + ' · ' + esc(FT(t.faultTypeId).name) + '<br>' +
    '当前进度：' + esc(STATUS[t.status]) + (t.result ? '，最近处理结果：' + esc(t.result) : '') + '</div>'
  ).join('');
  const body = '<div class="notice notice-warn">该位置近期已有同类故障的报修工单，请确认处理方式。</div>' +
    '<div class="section-title">原工单（' + dup.length + ' 条）</div>' + cards +
    '<div class="section-title">差异说明（仍然新建时必填）</div>' +
    '<div class="field"><textarea class="textarea" id="diffNote" placeholder="请说明本次报修与原工单的不同之处，例如：上次修的是左水龙头，这次是右水龙头"></textarea></div>' +
    '<p class="small muted">关联后本次报修并入原工单，不生成新工单。</p>';
  const foot = '<button type="button" class="btn btn-ghost" data-action="close-modal">先不提交</button>' +
    '<button type="button" class="btn btn-primary" data-action="dup-link" data-id="' + dup[0].id + '">关联到原工单 ' + dup[0].id + '</button>' +
    '<button type="button" class="btn btn-warn" data-action="dup-new">仍然新建（填差异说明）</button>';
  openModal('重复报修提醒', body, foot, false);
}

/* ---------- 事件 ---------- */
function switchRole(role) {
  if (!ROLE[role]) return;
  ui.role = role; ui.view = DEFAULT_VIEW[role]; ui.filterStatus = '';
  ui.userId = (db.users.find(u => u.role === role) || db.users[0]).id;
  if (role === 'student') ui.draft = blankDraft();
  render(); toast('已切换为' + ROLE[role], 'info');
}

function confirmReset() {
  openModal('重置数据',
    '<div class="notice notice-danger">将清空全部工单、时间线、上传图片与评价记录，并恢复初始业务数据。此操作不可撤销。</div>',
    '<button type="button" class="btn btn-ghost" data-action="close-modal">取消</button>' +
    '<button type="button" class="btn btn-danger" data-action="confirm-reset">确认重置</button>', false);
}

function compressImage(file) {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        try {
          const max = 760;
          const scale = Math.min(1, max / Math.max(img.width, img.height));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(img.width * scale));
          c.height = Math.max(1, Math.round(img.height * scale));
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          resolve(c.toDataURL('image/jpeg', 0.62));
        } catch (e) { resolve(String(reader.result)); }
      };
      img.onerror = () => resolve(String(reader.result));
      img.src = String(reader.result);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

function onPhotoChange(e) {
  const files = Array.from((e.target && e.target.files) || []);
  if (!files.length) return;
  Promise.all(files.filter(f => f.type && f.type.indexOf('image/') === 0).map(compressImage)).then(list => {
    list.forEach(src => { if (src && ui.draft) ui.draft.images.push(src); });
    renderPhotoPreview();
    toast('已添加 ' + list.filter(Boolean).length + ' 张图片（本地预览）', 'success');
  });
  if (e.target) e.target.value = '';
}

function onFieldChange(e) {
  const el = e.target;
  if (!el) return;
  if (el.id === 'photoInput') { onPhotoChange(e); return; }
  if (el.id === 'statusFilter') { ui.filterStatus = el.value; renderContent(); return; }
  if (el.id === 'identitySelect') {
    if (e.type === 'input') return;  // 统一交给 change 处理，避免重复渲染
    ui.userId = el.value;
    if (ui.role === 'student') ui.draft = blankDraft();
    render();
    return;
  }
  if (el.dataset && el.dataset.field && ui.draft) ui.draft[el.dataset.field] = el.value;
}

function onClick(e) {
  const target = e.target;
  if (target && target.id === 'modalMask') { closeModal(); return; }
  const el = target && target.closest ? target.closest('[data-action]') : null;
  if (!el) return;
  const a = el.dataset.action, id = el.dataset.id;
  switch (a) {
    case 'role': switchRole(el.dataset.role); break;
    case 'view': ui.view = el.dataset.view; ui.filterStatus = ''; renderContent(); renderNav(); break;
    case 'fast-forward': fastForward(); break;
    case 'reset': confirmReset(); break;
    case 'confirm-reset': resetData(); break;
    case 'close-modal': closeModal(); break;
    case 'detail': openDetail(id); break;
    case 'submit-repair': doSubmitRepair(); break;
    case 'pick-photo': { const f = document.getElementById('photoInput'); if (f && f.click) f.click(); break; }
    case 'remove-draft-image': {
      const i = Number(el.dataset.index);
      if (ui.draft && ui.draft.images) { ui.draft.images.splice(i, 1); renderPhotoPreview(); }
      break;
    }
    case 'dup-link': {
      const res = submitRepair(ui.pendingForm, { linkTo: id });
      if (res) { ui.pendingForm = null; ui.draft = blankDraft(); render(); openDetail(res.ticket.id); }
      break;
    }
    case 'dup-new': {
      const box = document.getElementById('diffNote');
      const diff = box ? box.value.trim() : '';
      const res = submitRepair(ui.pendingForm, { forceNew: true, diffNote: diff });
      if (res) {
        ui.pendingForm = null; ui.draft = blankDraft(); render(); openDetail(res.ticket.id);
      }
      break;
    }
    case 'open-form': openForm(el.dataset.kind, id); break;
    case 'form-submit': handleFormSubmit(el.dataset.kind, id); break;
    case 'star': setStars(Number(el.dataset.value)); break;
    case 'resolve-transfer': resolveTransfer(el.dataset.req, el.dataset.agree === '1', curUser().name); render(); break;
    case 'withdraw-transfer': withdrawTransfer(el.dataset.req); render(); break;
    case 'reclaim': if (reclaimTicket(id)) { render(); toast('工单已收回人工池，请在「人工派单池」手工派单', 'warn'); } break;
    case 'zoom': {
      const src = el.dataset.src;
      if (src) {
        const host = document.getElementById('modalHost');
        const back = host.innerHTML;
        host.innerHTML = back + '<div class="zoom-mask" id="zoomMask"><img src="' + src + '" alt="现场图片"></div>';
        const zm = document.getElementById('zoomMask');
        if (zm) zm.addEventListener('click', function () { const z = document.getElementById('zoomMask'); if (z) z.remove(); });
      }
      break;
    }
    default: toast('未处理的操作：' + a, 'error');
  }
}

function bindEvents() {
  document.addEventListener('click', onClick);
  document.addEventListener('input', onFieldChange);
  document.addEventListener('change', onFieldChange);
}

function init() {
  db = load();
  if (!db || !db.tickets) { db = seedDB(); save(); }
  ui.role = 'student'; ui.view = 'new';
  ui.userId = (db.users.find(u => u.role === 'student') || db.users[0]).id;
  ui.draft = blankDraft();
  bindEvents();
  checkTransferTimeout();
  render();
  const tos = checkAllTimeouts();
  if (tos.length) toast('检测到 ' + tos.length + ' 条超时工单，列表中已标红', 'warn');
}

if (typeof document !== 'undefined' && document.addEventListener && document.getElementById) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
