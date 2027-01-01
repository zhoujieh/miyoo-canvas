// @ts-check

const MAX_HOTWORDS = 64;
const MAX_HOTWORD_LEN = 24;
const SENSITIVE_HOTWORD_RE = /(?:https?:\/\/|file:\/\/|\/(?:Users|home|var|tmp|private|etc|opt|root|Volumes)\b|\\|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{10,}|api[_-]?key|token=|secret=|password=|\r|\n)/i;

export const DEFAULT_HOMOPHONE_RULES = Object.freeze([
  ['欧卡', 'Orca'], ['奥卡', 'Orca'], ['欧咖', 'Orca'],
  ['米优', 'MiYoo'], ['米友', 'MiYoo'], ['米悠', 'MiYoo'], ['咪优', 'MiYoo'], ['咪友', 'MiYoo'],
  ['波泰托', 'Poteto'], ['波太托', 'Poteto'], ['波太拖', 'Poteto'], ['波泰拖', 'Poteto'], ['坡泰托', 'Poteto'],
  ['哈弗', 'Hover'], ['哈佛', 'Hover'], ['霍弗', 'Hover'], ['哈伏', 'Hover'],
  ['派丁', 'Padding'], ['帕丁', 'Padding'], ['拍丁', 'Padding'],
  ['玛金', 'Margin'], ['马金', 'Margin'],
  ['泰布', 'Tab'], ['态步', 'Tab'], ['太布', 'Tab'], ['弗莱克斯', 'Flex'], ['波特', 'Bot'],
  ['画版', '画板'], ['化版', '画板'], ['角囊', '胶囊'], ['胶囊', '胶囊'], ['流白', '留白'],
  ['原角', '圆角'], ['元角', '圆角'], ['对棋', '对齐'], ['对其', '对齐'],
  ['吊大', '调大'], ['掉大', '调大'], ['吊小', '调小'], ['掉小', '调小'],
  ['导航蓝', '导航栏'], ['浅栏', '浅蓝'], ['型高', '行高'],
  ['绘画', '会话'],
].map(([from, to]) => Object.freeze({ from, to })));

/** 常见 UI/画布术语字级拼音桶（用于画布动态中文热词的声韵母同音纠偏）。 */
const CJK_PINYIN_MAP = Object.freeze({
  胶: 'jiao', 角: 'jiao', 交: 'jiao', 教: 'jiao', 较: 'jiao', 脚: 'jiao',
  囊: 'nang', 朗: 'nang', 登: 'deng', 等: 'deng', 灯: 'deng',
  录: 'lu', 路: 'lu', 露: 'lu', 陆: 'lu', 页: 'ye', 业: 'ye', 夜: 'ye', 叶: 'ye',
  画: 'hua', 化: 'hua', 话: 'hua', 划: 'hua', 板: 'ban', 版: 'ban', 半: 'ban', 办: 'ban',
  圆: 'yuan', 原: 'yuan', 元: 'yuan', 员: 'yuan', 源: 'yuan', 对: 'dui', 队: 'dui',
  齐: 'qi', 棋: 'qi', 其: 'qi', 期: 'qi', 起: 'qi', 启: 'qi',
  调: 'tiao', 吊: 'diao', 掉: 'diao', 条: 'tiao', 跳: 'tiao',
  留: 'liu', 流: 'liu', 柳: 'liu', 六: 'liu', 白: 'bai', 百: 'bai', 摆: 'bai',
  会: 'hui', 绘: 'hui', 汇: 'hui', 灰: 'hui', 回: 'hui', 组: 'zu', 阻: 'zu', 租: 'zu',
  件: 'jian', 建: 'jian', 键: 'jian', 间: 'jian', 减: 'jian', 简: 'jian', 渐: 'jian',
  库: 'ku', 酷: 'ku', 苦: 'ku', 需: 'xu', 虚: 'xu', 须: 'xu', 序: 'xu', 续: 'xu',
  求: 'qiu', 球: 'qiu', 看: 'kan', 刊: 'kan', 砍: 'kan', 按: 'an', 案: 'an', 暗: 'an', 安: 'an',
  钮: 'niu', 扭: 'niu', 牛: 'niu', 边: 'bian', 编: 'bian', 变: 'bian', 便: 'bian',
  框: 'kuang', 况: 'kuang', 旷: 'kuang', 描: 'miao', 秒: 'miao', 苗: 'miao',
  线: 'xian', 现: 'xian', 显: 'xian', 限: 'xian', 险: 'xian', 卡: 'ka', 咖: 'ka',
  片: 'pian', 偏: 'pian', 篇: 'pian', 字: 'zi', 自: 'zi', 子: 'zi', 紫: 'zi',
  号: 'hao', 好: 'hao', 耗: 'hao', 颜: 'yan', 延: 'yan', 严: 'yan', 演: 'yan', 沿: 'yan',
  色: 'se', 设: 'she', 射: 'she', 背: 'bei', 倍: 'bei', 备: 'bei',
  景: 'jing', 精: 'jing', 净: 'jing', 静: 'jing', 警: 'jing',
  距: 'ju', 局: 'ju', 聚: 'ju', 具: 'ju', 居: 'ju', 句: 'ju',
  输: 'shu', 书: 'shu', 数: 'shu', 属: 'shu', 树: 'shu', 竖: 'shu', 入: 'ru', 如: 'ru',
  导: 'dao', 倒: 'dao', 到: 'dao', 道: 'dao', 航: 'hang', 行: 'hang',
  栏: 'lan', 蓝: 'lan', 览: 'lan', 懒: 'lan', 侧: 'ce', 测: 'ce', 策: 'ce',
  顶: 'ding', 定: 'ding', 丁: 'ding', 订: 'ding', 底: 'di', 低: 'di', 地: 'di', 第: 'di', 递: 'di',
  部: 'bu', 步: 'bu', 布: 'bu', 补: 'bu', 不: 'bu', 弹: 'tan', 谈: 'tan',
  窗: 'chuang', 创: 'chuang', 抽: 'chou', 筹: 'chou', 屉: 'ti', 提: 'ti', 替: 'ti', 体: 'ti', 题: 'ti',
  标: 'biao', 表: 'biao', 签: 'qian', 前: 'qian', 浅: 'qian', 嵌: 'qian',
  图: 'tu', 突: 'tu', 涂: 'tu', 评: 'ping', 平: 'ping', 屏: 'ping', 凭: 'ping',
  论: 'lun', 轮: 'lun', 修: 'xiu', 休: 'xiu', 改: 'gai', 盖: 'gai', 概: 'gai',
  单: 'dan', 淡: 'dan', 蛋: 'dan', 悬: 'xuan', 选: 'xuan', 旋: 'xuan',
  停: 'ting', 听: 'ting', 厅: 'ting', 阴: 'yin', 隐: 'yin', 引: 'yin', 音: 'yin',
  影: 'ying', 应: 'ying', 硬: 'ying', 映: 'ying', 透: 'tou', 头: 'tou', 投: 'tou',
  明: 'ming', 名: 'ming', 命: 'ming', 度: 'du', 读: 'du', 独: 'du',
  宽: 'kuan', 款: 'kuan', 高: 'gao', 搞: 'gao', 稿: 'gao', 大: 'da', 打: 'da', 达: 'da', 搭: 'da',
  小: 'xiao', 消: 'xiao', 效: 'xiao', 销: 'xiao', 主: 'zhu', 注: 'zhu', 柱: 'zhu', 助: 'zhu',
  次: 'ci', 词: 'ci', 磁: 'ci', 首: 'shou', 手: 'shou', 收: 'shou', 受: 'shou',
  列: 'lie', 裂: 'lie', 格: 'ge', 隔: 'ge', 个: 'ge', 各: 'ge', 栅: 'shan', 删: 'shan', 闪: 'shan',
  网: 'wang', 往: 'wang', 望: 'wang', 态: 'tai', 台: 'tai', 太: 'tai',
  状: 'zhuang', 装: 'zhuang', 撞: 'zhuang', 错: 'cuo', 措: 'cuo', 误: 'wu', 无: 'wu', 务: 'wu', 物: 'wu',
  示: 'shi', 视: 'shi', 式: 'shi', 试: 'shi', 事: 'shi', 是: 'shi', 时: 'shi', 实: 'shi', 适: 'shi',
  文: 'wen', 问: 'wen', 稳: 'wen', 本: 'ben', 笨: 'ben',
  微: 'wei', 尾: 'wei', 位: 'wei', 维: 'wei', 为: 'wei', 未: 'wei', 动: 'dong', 懂: 'dong', 冻: 'dong',
});

/** @param {unknown} rawHotwords @returns {string[]} */
export function sanitizePolishHotwords(rawHotwords) {
  if (!Array.isArray(rawHotwords)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const item of rawHotwords) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/\s+/g, ' ');
    if (!cleaned || cleaned.length < 2 || cleaned.length > MAX_HOTWORD_LEN || SENSITIVE_HOTWORD_RE.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_HOTWORDS) break;
  }
  return out;
}

/** @param {string} ch */
export function charPinyinKey(ch) {
  return /** @type {Record<string, string>} */ (CJK_PINYIN_MAP)[ch] || '';
}

/** 判断两个同长中文词是否构成同音/近音映射。 @param {string} src @param {string} target */
export function isCjkPhoneticMatch(src, target) {
  if (src === target || src.length !== target.length || src.length < 2) return false;
  let exact = 0;
  let phonetic = 0;
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === target[i]) { exact += 1; phonetic += 1; }
    else {
      const p1 = charPinyinKey(src[i]);
      const p2 = charPinyinKey(target[i]);
      if (p1 && p2 && p1 === p2) phonetic += 1;
      else return false;
    }
  }
  return phonetic === target.length && exact < target.length;
}

/** 结合固定 UI 同音表 + 画布动态热词声韵母/大小写规范化做确定性纠偏。 @param {string} text @param {string[]} [hotwords] */
export function applyDynamicHotwordHomophones(text, hotwords = []) {
  const safeHotwords = sanitizePolishHotwords(hotwords);
  const hotwordSet = new Set(safeHotwords.map(item => item.toLowerCase()));
  let out = text;

  for (const { from, to } of DEFAULT_HOMOPHONE_RULES) {
    if (!out.includes(from)) continue;
    const isPoteto = to === 'Poteto';
    const allow = isPoteto
      ? hotwordSet.has('poteto')
      : (hotwordSet.size === 0 || hotwordSet.has(to.toLowerCase()) || /[A-Za-z]/.test(to)
        || from !== '绘画' || hotwordSet.has('会话') || hotwordSet.has('画板') || hotwordSet.has('orca'));
    if (allow) out = out.split(from).join(to);
  }

  for (const hw of safeHotwords) {
    if (/^[A-Za-z][A-Za-z0-9._-]{1,}$/.test(hw)) {
      const escaped = hw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'gi'), hw);
    }
  }

  const cjkHotwords = safeHotwords.filter(hw => /^[\u4e00-\u9fff]{2,10}$/.test(hw)).sort((a, b) => b.length - a.length);
  for (const hw of cjkHotwords) {
    // 合并被 ASR 误断单个逗号的 4 字及以上中文热词（如「需求，看板」→「需求看板」）
    if (hw.length >= 4) {
      for (let split = 2; split <= hw.length - 2; split += 1) {
        const broken = `${hw.slice(0, split)}，${hw.slice(split)}`;
        if (out.includes(broken)) out = out.split(broken).join(hw);
      }
    }
    const len = hw.length;
    if (out.length < len) continue;
    let next = '';
    let i = 0;
    while (i <= out.length - len) {
      const span = out.slice(i, i + len);
      if (/^[\u4e00-\u9fff]+$/.test(span) && isCjkPhoneticMatch(span, hw)) { next += hw; i += len; }
      else { next += out[i]; i += 1; }
    }
    out = next + out.slice(i);
  }
  return out;
}

/** 动态热词裁剪至 Top-12 最相关词（压低 LLM Prompt Token 开销）。 @param {string} text @param {string[]} hotwords @param {number} [limit] */
export function selectTopHotwords(text, hotwords, limit = 12) {
  const safe = sanitizePolishHotwords(hotwords);
  if (safe.length <= limit) return safe;
  const lowerText = String(text || '').toLowerCase();
  const textChars = new Set([...lowerText]);
  const textPinyins = new Set([...lowerText].map(charPinyinKey).filter(Boolean));
  const scored = safe.map((word, index) => {
    const lower = word.toLowerCase();
    let score = lowerText.includes(lower) ? 100 : 0;
    for (const ch of lower) {
      if (textChars.has(ch)) score += 6;
      const py = charPinyinKey(ch);
      if (py && textPinyins.has(py)) score += 4;
    }
    if (/^[A-Za-z]/.test(word)) score += 8;
    return { word, score, index };
  });
  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return scored.slice(0, limit).map(item => item.word);
}
