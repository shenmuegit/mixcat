export const templateNodes = [
  { id: 'node-editor', name: '策划编辑', role: '整理更新公告', archived: false },
  { id: 'node-facts', name: '事实核查', role: '核对来源和版本', archived: false },
  { id: 'node-review', name: '发布复核', role: '确认交付范围', archived: true },
] as const;

export type TemplateNodeId = (typeof templateNodes)[number]['id'];

export type TemplateMessage = {
  id: string;
  nodeId: TemplateNodeId;
  fromUser: boolean;
  time: string;
  text: string;
};

export const templateMessages: readonly TemplateMessage[] = [
  { id: 'MSG-101', nodeId: 'node-editor', fromUser: true, time: '09:06', text: '请以 12 月更新清单为依据整理公告。读者主要是当前使用 Mixcat 管理项目的用户。' },
  { id: 'MSG-102', nodeId: 'node-editor', fromUser: false, time: '09:08', text: '我已将更新清单按项目、会话和图像工作区分组。会在各段标明用户可以从哪个入口看到变化。' },
  { id: 'MSG-103', nodeId: 'node-editor', fromUser: false, time: '09:12', text: '公告第一节已列出每个入口。请事实核查确认正式客户端的版本、更新日期及两条发布依据。' },
  { id: 'MSG-104', nodeId: 'node-facts', fromUser: false, time: '09:14', text: '已收到公告初稿和更新清单。我会按编号核对发布日期和实际入口，并把确认后的出处附在核对清单内。' },
  { id: 'MSG-105', nodeId: 'node-facts', fromUser: true, time: '09:17', text: '请区分交付内容与样例。示例的截图以设计评审为出处，不能当作正式项目的数据。' },
  { id: 'MSG-106', nodeId: 'node-facts', fromUser: false, time: '09:22', text: '两张图分别在工作流与设计评审拍摄，出处已记录。公告可保留工作流截图，评审截图放在预览附录。' },
  { id: 'MSG-107', nodeId: 'node-editor', fromUser: false, time: '09:26', text: '公告已补充节点会话的复核入口。图像工作区使用运行记录作为图示，读者可回到对应的作品。' },
  { id: 'MSG-108', nodeId: 'node-facts', fromUser: false, time: '09:33', text: '版本和日期已通过两项记录核对。将发布核对表和修订后的附录移交给发布复核。' },
  { id: 'MSG-109', nodeId: 'node-review', fromUser: false, time: '09:35', text: '交接材料已齐备。正在检查从公告正文打开附录时，标题、项目范围和来源编号是否能对应。' },
  { id: 'MSG-110', nodeId: 'node-review', fromUser: false, time: '09:40', text: '发布核对已通过。请策划编辑保留已核对的日期，并引用检查表中的正式入口作为发布依据。' },
  { id: 'MSG-111', nodeId: 'node-review', fromUser: true, time: '09:43', text: '已确认交付范围。请保持附件和核对记录可查，再将本轮发布复核节点归档。' },
  { id: 'MSG-112', nodeId: 'node-facts', fromUser: true, time: '09:45', text: '请保留此次核对追溯用的记录编号，下次发现截图位置有变化时可以定位原始说明。' },
  { id: 'MSG-113', nodeId: 'node-editor', fromUser: true, time: '09:47', text: '已收到发布复核意见。请把核对表和当前公告收在同一个项目目录，公开正文只引用已核对的资料。' },
  { id: 'MSG-114', nodeId: 'node-editor', fromUser: false, time: '09:52', text: '最终文档和附录已并列整理。可以在工作面板切换公告与核对清单，预览会跟随选中的资源。' },
  { id: 'MSG-115', nodeId: 'node-facts', fromUser: false, time: '09:55', text: '出处编号和核对表已对应。公告链接打开的是当前项目中的核对表，未引用后续未确认的记录。' },
  { id: 'MSG-116', nodeId: 'node-editor', fromUser: false, time: '10:02', text: '公告摘要用了三个入口，确保标题与真实菜单一致。可从项目会话历史回到本轮的核对和交接。' },
  { id: 'MSG-117', nodeId: 'node-editor', fromUser: false, time: '10:05', text: '附录列出了已核对的截图、项目路径及版本来源。当前正文可以作为下一次发布检查的起点。' },
  { id: 'MSG-118', nodeId: 'node-facts', fromUser: false, time: '10:09', text: '本轮核对完成。要对上次的入口位置再确认，可以从发布清单的对应记录查看原说明。' },
  { id: 'MSG-119', nodeId: 'node-editor', fromUser: false, time: '10:12', text: '发布前最后一步是检查目录中的正文与附录版本。需要补写的说明仍可放在当前节点会话。' },
];

type TemplateHandoff = { id: string; from: TemplateNodeId; to: TemplateNodeId; sourceId: string; title: string };

export const templateHandoffs: readonly TemplateHandoff[] = [
  { id: 'HANDOFF-01', from: 'node-editor', to: 'node-facts', sourceId: 'MSG-103', title: '公告初稿与发布依据' },
  { id: 'HANDOFF-02', from: 'node-facts', to: 'node-review', sourceId: 'MSG-108', title: '已核对的发布清单' },
  { id: 'HANDOFF-03', from: 'node-review', to: 'node-editor', sourceId: 'MSG-110', title: '发布核对意见' },
];

export const templateResources = [
  { id: 'DOC-021', title: '更新公告', path: '发布材料/更新公告.md', state: '已提交',
    contents: '12 月更新公告\n\n工作流\n从节点会话查看人工核对记录。\n\n图像工作区\n从运行记录定位原生运行和对应成果。\n\n发布依据\n更新清单已核对，参见发布核对表。' },
  { id: 'DOC-022', title: '发布核对表', path: '发布材料/发布核对表.md', state: '已核对',
    contents: '发布核对表\n\n✓ 版本和发布日期已逐条比对。\n✓ 公告的三个入口与正式客户端一致。\n✓ 实机截图和评审样例有各自出处。\n\n原记录 MSG-108 · 事实核查' },
  { id: 'DOC-023', title: '截图索引', path: '交付证据/截图索引.md', state: '已提交',
    contents: '截图索引\n\n工作流节点会话 · 发布材料\nComfyUI 运行记录 · 已核对的原生回执\n设计评审界面 · 固定样例数据' },
] as const;
