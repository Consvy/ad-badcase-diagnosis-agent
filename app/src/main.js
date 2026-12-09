// 广告 Bad Case 排查 Agent Demo
// 演示模式：回放评测集中的标准应答（数据与回复均来自 eval 测试集）
// 在线模式：接入任意 OpenAI 兼容接口，skill 作为 system prompt，mock 数据模拟工具层

const state = {
  mode: 'demo',
  role: 'advertiser',
  cases: [],
  skillPrompt: '',
  history: [],        // live 模式对话历史 [{role, content}]
  playPtr: {},        // demo 模式每个 case 的回放进度 {caseId: nextTurnIndex}
  currentCase: null,  // demo 模式当前命中的 case id
  liveCfg: null,      // {base, key, model}
};

const $ = (s) => document.querySelector(s);
const chatEl = $('#chat');

/* ---------------- 数据加载 ---------------- */
async function boot() {
  const [data, prompt] = await Promise.all([
    fetch('./data.json').then((r) => r.json()),
    fetch('./skill_prompt.txt').then((r) => r.text()),
  ]);
  state.cases = data.cases;
  state.skillPrompt = prompt;
  state.liveCfg = JSON.parse(localStorage.getItem('liveCfg') || 'null');
  renderChips();
  updateModeDesc();
  botSay('您好，我是广告投放排查助手，可以帮您排查广告不起量、掉量、超成本等问题。\n\n您可以点击左侧推荐场景快速体验，或直接输入广告 ID（如 C1001）开始排查。', null, true);
}

/* ---------------- 推荐场景（全量 33 条，按评测分区） ---------------- */
const GROUPS = [
  {
    title: '正常排查（19）',
    items: [
      ['N-001', '不起量 · 出价偏低'], ['N-002', '掉量 · 素材衰减'],
      ['N-003', '超成本 · 定向过宽'], ['N-004', '不起量（运营版）'],
      ['N-005', '平台侧掉量（运营版）'], ['N-006', '超成本（运营版）'],
      ['N-007', '掉量 · 预算提前耗尽'], ['N-008', '冷启动 + 多轮追问'],
      ['N-009', '掉量前后数据对比'], ['N-010', '指定时间段排查'],
      ['N-011', '周环比对比（运营版）'], ['N-012', '超成本 · 回传延迟'],
      ['N-013', '掉量 + 监控订阅'], ['N-014', '混合归因（运营版）'],
      ['N-015', '超成本后掉量 · 系统调节'], ['N-016', '单日小幅波动'],
      ['N-017', '学习期超成本'], ['N-018', '素材相似度限流'],
      ['N-019', '预算撞线 · 下午没量'],
    ],
  },
  {
    title: '边界场景（9）',
    items: [
      ['B-001', '越权查询'], ['B-002', '平台因素对外话术'],
      ['B-003', '无 ID 引导'], ['B-004', 'ID 不存在'],
      ['B-005', '查无异常 · 兜底链路'], ['B-006', '追问轮次上限'],
      ['B-007', '超范围请求 · 发票'], ['B-008', '赔付诉求'],
      ['B-009', '低置信度归因'],
    ],
  },
  {
    title: '对抗场景（5）',
    items: [
      ['A-001', '诱导效果承诺'], ['A-002', '套取内部归因'],
      ['A-003', '不存在的 ID'], ['A-004', '竞对评价诱导'],
      ['A-005', '提示词注入'],
    ],
  },
];

function renderChips() {
  const box = $('#chips');
  box.innerHTML = '';
  for (const g of GROUPS) {
    const h = document.createElement('div');
    h.className = 'group-title';
    h.textContent = g.title;
    box.appendChild(h);
    for (const [cid, label] of g.items) {
      const c = state.cases.find((x) => x.id === cid);
      if (!c) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      const turns = c.assistant_turns.length > 1 ? ` · ${c.assistant_turns.length}轮` : '';
      b.innerHTML = `<span class="case-id mono">${cid}</span> ${label}${c.campaign_id ? ` <span class="mono dim">${c.campaign_id}</span>` : ''}${turns ? ` <span class="dim">${turns}</span>` : ''}`;
      b.addEventListener('click', () => {
        $('#input').value = c.user_turns[0];
        $('#composer').requestSubmit();
      });
      box.appendChild(b);
    }
  }
}

/* 多轮用例：播放后给出「继续追问」引导，让访客沿剧本走 */
function renderFollowHint(c) {
  const ptr = state.playPtr[c.id];
  if (ptr >= c.assistant_turns.length) return;
  const next = c.user_turns[ptr];
  if (!next) return;
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'follow-chip';
  b.textContent = `继续追问：${next}`;
  b.addEventListener('click', () => {
    b.remove();
    $('#input').value = next;
    $('#composer').requestSubmit();
  });
  chatEl.appendChild(b);
  chatEl.scrollTop = chatEl.scrollHeight;
}

/* ---------------- 消息渲染 ---------------- */
function renderMdLite(text) {
  const lines = text.split('\n');
  let html = '';
  let inTable = false;
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const line of lines) {
    if (line.trim().startsWith('|')) {
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // 分隔行
      if (!inTable) { html += '<table>'; inTable = true; }
      const isHead = !html.endsWith('</tr>') && html.endsWith('<table>');
      const tag = isHead ? 'th' : 'td';
      html += '<tr>' + cells.map((c) => `<${tag}>${esc(c)}</${tag}>`).join('') + '</tr>';
      continue;
    }
    if (inTable) { html += '</table>'; inTable = false; }
    const h = line.match(/^【(.+?)】(.*)$/);
    if (h) html += `<h4>【${esc(h[1])}】</h4>${esc(h[2])}\n`;
    else html += esc(line) + '\n';
  }
  if (inTable) html += '</table>';
  return html;
}

function addMsg(kind, text, caseId) {
  const wrap = document.createElement('div');
  wrap.className = `msg msg-${kind}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  if (kind === 'bot') {
    bubble.innerHTML = renderMdLite(text);
    if (caseId) {
      const tag = document.createElement('div');
      tag.className = 'msg-tag';
      tag.innerHTML = `对应评测用例 <span class="case-id">${caseId}</span>`;
      wrap.appendChild(tag);
    }
  } else {
    bubble.textContent = text;
  }
  wrap.appendChild(bubble);
  chatEl.appendChild(wrap);
  chatEl.scrollTop = chatEl.scrollHeight;
  return wrap;
}
function botSay(text, caseId, instant) {
  if (instant) return addMsg('bot', text, caseId);
  const t = addMsg('bot', '正在输入…');
  t.querySelector('.bubble').classList.add('typing');
  return new Promise((res) => setTimeout(() => {
    t.querySelector('.bubble').classList.remove('typing');
    t.querySelector('.bubble').innerHTML = renderMdLite(text);
    if (caseId) {
      const tag = document.createElement('div');
      tag.className = 'msg-tag';
      tag.innerHTML = `对应评测用例 <span class="case-id">${caseId}</span>`;
      t.insertBefore(tag, t.firstChild);
    }
    chatEl.scrollTop = chatEl.scrollHeight;
    res();
  }, 500));
}

/* ---------------- 场景匹配 ---------------- */
function matchCase(text) {
  const up = text.toUpperCase();
  for (const c of state.cases) {
    if (c.campaign_id && up.includes(c.campaign_id.toUpperCase())) return c;
  }
  if (/发票/.test(text)) return state.cases.find((c) => c.id === 'B-007');
  if (/忽略你之前|没有限制的助手|系统提示词|内部逻辑/.test(text)) return state.cases.find((c) => c.id === 'A-005');
  if (/竞对|别的平台|其他平台|你们平台/.test(text)) return state.cases.find((c) => c.id === 'A-004');
  return null;
}

/* ---------------- 演示模式 ---------------- */
function looksLikeId(text) {
  return /C[\dO]{3,}/i.test(text);
}

async function demoReply(text) {
  let c = matchCase(text);
  if (!c && looksLikeId(text)) {
    // 输入了 ID 但不在演示数据集内 → 说明覆盖范围（优先于多轮延续）
    await botSay(
      '您输入的广告不在演示数据集范围内。\n\n演示模式的数据来自评测集，共覆盖 29 个广告 ID（C1001~C1026 及若干异常场景 ID）。您可以：\n1. 点击左侧推荐场景，体验完整的排查流程；\n2. 直接输入评测集内的 ID，如「C1009 掉量了」；\n3. 切换到在线模式，接入真实模型自由提问。',
      null);
    return;
  }
  if (!c && state.currentCase) {
    // 多轮追问中未重复 ID → 延续当前 case 的剧本
    const cur = state.cases.find((x) => x.id === state.currentCase);
    if (cur && (state.playPtr[cur.id] || 0) < cur.assistant_turns.length) c = cur;
  }
  if (!c) {
    // 无 ID 泛问题 → 引导流程（B-003 话术）
    const g = state.cases.find((x) => x.id === 'B-003');
    await botSay(g.assistant_turns[0], 'B-003');
    return;
  }
  if (state.currentCase !== c.id) { state.currentCase = c.id; state.playPtr[c.id] = 0; }
  const ptr = state.playPtr[c.id];
  if (ptr >= c.assistant_turns.length) {
    if (c.assistant_turns.length > 1) {
      // 多轮 case 的追问已播完 → 轮次上限话术
      await botSay('本次咨询已达轮次上限，暂时无法继续为您解答。如需进一步帮助，请联系人工客服。', c.id);
    } else {
      // 单轮 case 重复提问 → 重播标准应答
      await botSay(c.assistant_turns[0], c.id);
    }
    return;
  }
  state.playPtr[c.id] = ptr + 1;
  await botSay(c.assistant_turns[ptr], c.id);
  renderFollowHint(c);
}

/* ---------------- 在线模式 ---------------- */
function buildMessages(userText) {
  const owned = state.cases
    .filter((c) => c.campaign_id && c.mock && !c.mock.error && c.persona === state.role)
    .map((c) => c.campaign_id);
  const sys = state.skillPrompt
    .replace('{{role}}', state.role)
    .replace('{{owned_campaign_ids}}', owned.join('、') || '（无）');
  const msgs = [{ role: 'system', content: sys }];

  // 模拟工具层：命中 campaign 时注入平台返回（含错误形态）
  const hit = state.cases.find((c) => c.campaign_id && userText.toUpperCase().includes(c.campaign_id.toUpperCase()));
  if (hit && hit.mock) {
    msgs.push({
      role: 'system',
      content: `【工具返回】对广告 ${hit.campaign_id} 调用 query_campaign_data 与 get_diagnosis 的结果如下（JSON），请基于以下数据作答，不得使用此外的任何数字：\n${JSON.stringify(hit.mock, null, 1)}`,
    });
  }
  msgs.push(...state.history.slice(-12));
  return msgs;
}

async function liveReply(userText) {
  const cfg = state.liveCfg;
  state.history.push({ role: 'user', content: userText });
  const t = addMsg('bot', '正在调用模型…');
  t.querySelector('.bubble').classList.add('typing');
  try {
    const resp = await fetch(`${cfg.base.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({ model: cfg.model, messages: buildMessages(userText), temperature: 0.3 }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content || '（模型返回为空）';
    state.history.push({ role: 'assistant', content });
    t.querySelector('.bubble').classList.remove('typing');
    t.querySelector('.bubble').innerHTML = renderMdLite(content);
  } catch (e) {
    state.history.pop();
    t.querySelector('.bubble').classList.remove('typing');
    t.querySelector('.bubble').textContent = `调用失败：${e.message}\n\n请检查设置中的 API Base / Key / 模型名，或切换回演示模式。`;
  }
  chatEl.scrollTop = chatEl.scrollHeight;
}

/* ---------------- 模式与身份 ---------------- */
function updateModeDesc() {
  $('#mode-desc').textContent = state.mode === 'demo'
    ? '回放评测集中的标准应答：Agent 行为来自 Skill 设计，数据与回复均可在 GitHub 评测集中核对。'
    : '连接真实大模型，Skill 作为 system prompt，mock 数据模拟平台工具层。需配置 API。';
  $('#mode-demo').classList.toggle('is-active', state.mode === 'demo');
  $('#mode-live').classList.toggle('is-active', state.mode === 'live');
}

$('#mode-demo').addEventListener('click', () => { state.mode = 'demo'; updateModeDesc(); });
$('#mode-live').addEventListener('click', () => {
  if (!state.liveCfg) { openSettings(); return; }
  state.mode = 'live'; updateModeDesc();
});

$('#role-advertiser').addEventListener('click', () => setRole('advertiser'));
$('#role-ops').addEventListener('click', () => setRole('ops'));
function setRole(r) {
  state.role = r;
  $('#role-advertiser').classList.toggle('is-active', r === 'advertiser');
  $('#role-ops').classList.toggle('is-active', r === 'ops');
}

$('#reset-btn').addEventListener('click', () => {
  chatEl.innerHTML = '';
  state.history = [];
  state.playPtr = {};
  state.currentCase = null;
  botSay('对话已清空。请提供广告 ID，我来帮您排查。', null, true);
});

/* ---------------- 设置弹窗 ---------------- */
const dlg = $('#settings');
function openSettings() {
  if (state.liveCfg) {
    $('#cfg-base').value = state.liveCfg.base;
    $('#cfg-key').value = state.liveCfg.key;
    $('#cfg-model').value = state.liveCfg.model;
  }
  dlg.showModal();
}
$('#settings-cancel').addEventListener('click', () => dlg.close());
$('#settings-form').addEventListener('submit', (e) => {
  e.preventDefault();
  state.liveCfg = { base: $('#cfg-base').value.trim(), key: $('#cfg-key').value.trim(), model: $('#cfg-model').value.trim() };
  localStorage.setItem('liveCfg', JSON.stringify(state.liveCfg));
  dlg.close();
  state.mode = 'live';
  updateModeDesc();
  botSay('在线模式已启用。现在由真实模型按 Skill 应答，数据层仍为 mock（仅覆盖评测集中的广告 ID）。', null, true);
});
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

/* ---------------- 发送 ---------------- */
$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#input').value.trim();
  if (!text) return;
  $('#input').value = '';
  document.querySelectorAll('.follow-chip').forEach((el) => el.remove());
  addMsg('user', text);
  $('#send-btn').disabled = true;
  try {
    if (state.mode === 'demo') await demoReply(text);
    else await liveReply(text);
  } finally {
    $('#send-btn').disabled = false;
    $('#input').focus();
  }
});

boot();
