import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { localDate, snapshotSchema, type Actor, type Lane, type NowItem, type Status, type WallNode } from '@braidwall/shared';
import { seedProject } from './board.ts';

type Demo = {
  slug: string; name: string; description: string;
  people: [string, string, Actor['icon']][];
  lanes: [string, string, string, Lane['icon'], Status][];
  // Parents index earlier milestones; author and contributors index the local credits.
  milestones: [number, number, string, string, Status, number[], number[], string][];
  live: [number, string, string, number[], number][];
};
const demos: Demo[] = [
  {
    slug: 'atlas', name: '海岸图鉴', description: '把沿岸观察记录做成一本可以离线阅读的自然手册。',
    people: [['采集组', '#5eead4', 'user'], ['排版助手', '#c4b5fd', 'bot'], ['巡检任务', '#7dd3fc', 'clock']],
    lanes: [
      ['野外采集', '样点、照片与物种记录', '#2dd4bf', 'layers', 'active'],
      ['交互图册', '从图像到可检索的物种卡', '#a78bfa', 'book', 'running'],
      ['离线发行', '打包、校验与分发', '#38bdf8', 'rocket', 'paused'],
    ],
    milestones: [
      [0, 16, '确定潮间带样点', '选出三个可重复走访的观察点。', 'done', [0], [], '保留潮位与天气，便于跨季节对照。'],
      [0, 6, '完成首轮样方记录', '合并礁石与沙滩两组观察表。', 'done', [0, 2], [0], '重复记录已合并，照片仍保留原始编号。'],
      [1, 6, '试排双栏物种卡', '小屏阅读需要反复横向滚动。', 'rejected', [1], [0], '改为单栏图注和折叠式观察笔记。'],
      [1, 2, '建立图文索引', '物种卡按栖息地与俗名交叉检索。', 'running', [1, 0], [1, 2], '优先用现场俗名展示，学名可作同义词。'],
      [2, 2, '封存原图包', '无损母版与浏览版分开归档。', 'sealed', [2], [1], '母版不进入便携包。'],
      [0, 0, '补采退潮期照片', '记录岩缝中的幼体与附着生物。', 'active', [0], [1], '下一次低潮补拍背光角度。'],
      [2, 0, '等待索引定版', '检索字段稳定后再发便携版。', 'paused', [2, 1], [3, 4], '只对变更的图片重新生成缩略图。'],
    ],
    live: [[0, '整理潮池观察笔记', '按样点核对照片与编号', [0], 23], [1, '生成图册预览', '复核双语图注', [1, 0], 71], [2, '检查离线包', '校验图片引用', [2], 8]],
  },
  {
    slug: 'beacon', name: '社区电台', description: '从选题、录音到后期制作，每周发布一段街区声音。',
    people: [['编辑部', '#fdba74', 'user'], ['混音台', '#93c5fd', 'terminal']],
    lanes: [['节目策划', '选题与口述史', '#fbbf24', 'book', 'active'], ['声音制作', '剪辑与字幕', '#60a5fa', 'terminal', 'running']],
    milestones: [
      [0, 9, '确定试播主题', '第一期讲述清晨开门的店铺。', 'done', [0], [], '每段访谈保留一处现场环境声。'],
      [0, 4, '整理市场采访', '精选早市摊主的三个故事。', 'done', [0], [0], '按开摊顺序编排。'],
      [1, 2, '录制片头', '用自行车铃声串起三段口述。', 'done', [1], [0], '留出旁白进入的停顿。'],
      [1, 0, '完成第一版混音', '耳机和小音箱分别监听。', 'running', [1, 0], [1, 2], '降低片头环境声，突出访谈人声。'],
    ],
    live: [[1, '校对逐字稿', '逐段对齐时间码', [0, 1], 12]],
  },
];

export function seed(db: DatabaseSync) {
  const now = Date.now();
  for (const demo of demos) {
    const { slug, name, description } = demo;
    const actors: Actor[] = demo.people.map(([name, color, icon], i) => ({
      id: `${slug}-credit-${i}`, slug: `${slug}-credit-${i}`, name, color, icon, origin: 'snapshot', revoked: false,
    }));
    function credit(indices: number[]) {
      return { actors: indices.map(i => actors[i].id), submittedBy: actors[indices[0]].id };
    }
    const lanes: Lane[] = demo.lanes.map(([name, description, color, icon, status], i) => ({
      id: `${slug}-lane-${i}`, slug: `track-${i}`, name, description, color, icon, status, version: 1, submittedBy: actors[0].id,
    }));
    const nodes: WallNode[] = demo.milestones.map(([lane, days, title, summary, status, people, parents, conclusion], i) => {
      const day = new Date(now);
      day.setDate(day.getDate() - days);
      return {
        id: `${slug}-entry-${i}`, slug: `entry-${i}`, laneId: lanes[lane].id, title, summary, status, date: localDate(day.getTime()),
        ...credit(people), parents: parents.map(index => `${slug}-entry-${index}`), conclusion, why: lanes[lane].description,
        artifacts: [`notes/${slug}/entry-${i}.md`], nextStep: demo.live.find(([index]) => index === lane)?.[1] ?? '',
        version: 1, durationMs: (27 + 19 * i) * 60_000,
      };
    });
    const live: NowItem[] = demo.live.map(([lane, title, summary, people, minutes], i) => ({
      ...credit(people), runId: randomUUID(), slug: `work-${i}`, laneId: lanes[lane].id, title, summary, version: 1,
      startedAt: now - minutes * 60_000, lastHeartbeatAt: now, staleAfterSec: 1800,
    }));
    seedProject(db, snapshotSchema.parse({
      schema: 'braidwall.snapshot/v1', actors, lanes, nodes, now: live,
      project: { id: slug, slug, name, description, version: 1, boardVersion: 1, archived: false, updatedAt: now, statusLabels: {} },
    }));
  }
}
