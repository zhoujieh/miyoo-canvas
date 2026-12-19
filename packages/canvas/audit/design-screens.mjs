import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDesignStates, states, themeScreens } from './design-states.mjs';

const USAGE = `用法: node packages/canvas/audit/design-screens.mjs [选项]

选项:
  --states <S1,S2,...>   指定要截图的状态（可多次传入，默认全部状态）
  --theme-screens        使用主题核查状态集（themeScreens）
  --theme <light|dark|all> 主题模式（默认 light）
  --sizes <WxH,...>      视口尺寸列表（默认 1440x900，例如 1440x900,1024x720）
  --out <目录>           输出目录（默认系统临时目录）
  --panel-variants       启用面板变体截图
  --verify-links         连线核查模式
  --verify-boards        画板核查模式
  --borders              采集可见外壳元素边框并输出 borders.md
  -h, --help             显示帮助`;

function parseSize(token) {
  const match = /^(\d+)x(\d+)$/i.exec(token.trim());
  if (!match) throw new Error(`无效视口尺寸: ${token}（格式应为 宽x高，如 1440x900）`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width <= 0 || height <= 0) throw new Error(`视口尺寸必须大于 0: ${token}`);
  return [width, height];
}

export function parseScreenArgs(argv, availableStates = states) {
  const validStates = new Set(availableStates);
  const selectedStates = [];
  let useThemeScreens = false;
  let theme = 'light';
  let sizes = [[1440, 900]];
  let outDir = null;
  let panelVariants = false;
  let verifyLinks = false;
  let verifyBoards = false;
  let borders = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--theme-screens') {
      useThemeScreens = true;
      continue;
    }
    if (arg === '--panel-variants') {
      panelVariants = true;
      continue;
    }
    if (arg === '--verify-links') {
      verifyLinks = true;
      continue;
    }
    if (arg === '--verify-boards') {
      verifyBoards = true;
      continue;
    }
    if (arg === '--borders') {
      borders = true;
      continue;
    }
    if (arg === '--states') {
      const value = argv[++i];
      if (!value) throw new Error('--states 需要参数');
      for (const item of value.split(',').map(s => s.trim()).filter(Boolean)) {
        if (!validStates.has(item)) throw new Error(`未知状态: ${item}`);
        if (!selectedStates.includes(item)) selectedStates.push(item);
      }
      continue;
    }
    if (arg === '--theme') {
      const value = argv[++i];
      if (!['light', 'dark', 'all'].includes(value)) {
        throw new Error(`--theme 仅支持 light、dark 或 all，收到: ${value ?? '(空)'}`);
      }
      theme = value;
      continue;
    }
    if (arg === '--sizes') {
      const value = argv[++i];
      if (!value) throw new Error('--sizes 需要参数');
      sizes = value.split(',').map(parseSize);
      continue;
    }
    if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('--out 需要目录参数');
      outDir = path.resolve(value);
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }

  const targetStates = selectedStates.length > 0
    ? selectedStates
    : (useThemeScreens ? [...themeScreens] : [...availableStates]);
  const themes = theme === 'all' ? ['light', 'dark'] : [theme];

  return {
    help,
    states: targetStates,
    themes,
    sizes,
    outDir,
    panelVariants,
    verifyLinks,
    verifyBoards,
    borders,
  };
}

export function formatShotFilename({ state, variant, theme, width, height }) {
  return `${[state, variant, theme].filter(Boolean).join('-')}-${width}x${height}.png`;
}

async function collectBorderRecords(browser) {
  return browser.evaluate(() => {
    const records = [];
    for (const node of document.querySelectorAll('body *')) {
      if (node.closest('[inert], [hidden], [data-board-surface], iframe') ||
        !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const { width, height, left, right, top, bottom } = node.getBoundingClientRect();
      if (!width || !height || right <= 0 || bottom <= 0 || left >= innerWidth || top >= innerHeight) continue;
      const selector = node.localName + [...node.classList].map(name => '.' + CSS.escape(name)).join('');
      const style = getComputedStyle(node);
      for (const side of ['top', 'right', 'bottom', 'left']) {
        const bw = style.getPropertyValue('border-' + side + '-width');
        if (parseFloat(bw) > 0) {
          records.push([selector, side, bw, style.getPropertyValue('border-' + side + '-color')]);
        }
      }
    }
    return records;
  });
}

export async function runParameterizedScreens(options) {
  const directory = options.outDir ?? await mkdtemp(path.join(tmpdir(), 'miyoo-design-screens-'));
  await mkdir(directory, { recursive: true });
  console.log('截图目录 ' + directory);

  const borderEntries = new Map();
  for (const theme of options.themes) {
    await runDesignStates(directory, async (browser, info) => {
      const filename = path.join(directory, formatShotFilename({ ...info, theme }));
      await browser.shot(filename);
      console.log(filename);
      if (options.borders) {
        const name = [info.state, info.variant, theme, `${info.width}x${info.height}`].filter(Boolean).join('-');
        for (const border of await collectBorderRecords(browser)) {
          const key = JSON.stringify(border);
          if (!borderEntries.has(key)) borderEntries.set(key, new Map());
          const occurrences = borderEntries.get(key);
          occurrences.set(name, (occurrences.get(name) || 0) + 1);
        }
      }
    }, options.states, {
      theme,
      sizes: options.sizes,
      panelVariants: options.panelVariants,
      verifyLinks: options.verifyLinks,
      verifyBoards: options.verifyBoards,
    });
  }

  if (options.borders) {
    const table = [
      '# 可见外壳边框核查',
      '',
      '| 选择器 | 边 | 宽度 | 颜色 | 状态 |',
      '| --- | --- | --- | --- | --- |',
      ...[...borderEntries].sort(([a], [b]) => a.localeCompare(b)).map(([key, occurrences]) => {
        const [selector, side, width, color] = JSON.parse(key);
        const stateSummary = [...occurrences].map(([name, count]) => `${name} (${count})`).join('、');
        return `| \`${selector}\` | ${side} | ${width} | ${color} | ${stateSummary} |`;
      }),
    ];
    await writeFile(path.join(directory, 'borders.md'), table.join('\n') + '\n');
  }

  return directory;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const parsed = parseScreenArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }
  await runParameterizedScreens(parsed);
}
