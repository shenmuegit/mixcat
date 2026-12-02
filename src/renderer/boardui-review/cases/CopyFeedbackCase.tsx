import { useRef } from 'react';
import { CopyNoticeStack, type CopyNoticeStackHandle } from '../../CopyNoticeStack';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import './copy-feedback-case.css';

const messages = [
  { id: 'MSG-019-01', text: '发布清单已核对，剩余两个截图待替换。' },
  { id: 'MSG-019-02', text: '新安装图可在运行记录中按日期定位。' },
  { id: 'MSG-019-03', text: '窄窗会保留原来选中的记录。' },
  { id: 'MSG-019-04', text: '完成后逐条核对文件和来源。' },
];

function CopyFeedbackSample({ reducedMotion }: { reducedMotion: boolean }) {
  const notices = useRef<CopyNoticeStackHandle>(null);
  return <section className="review-copy-workspace" aria-label="节点会话">
    <h2>节点会话</h2>
    <ul>{messages.map((message, index) => <li key={message.id}>
      <p>{message.text}</p>
      <button type="button" className="review-button" aria-label={`复制第 ${index + 1} 条样例消息`}
        onClick={event => notices.current?.announce(message.id, false, event.currentTarget)}>
        <Icon name="copy" size={16} />
      </button>
    </li>)}</ul>
    <CopyNoticeStack ref={notices} reducedMotion={reducedMotion} />
  </section>;
}

export const copyFeedbackCase: ReviewCase = {
  entryId: 19, caseId: 'toast', title: '节点会话复制反馈',
  render: ({ reducedMotion }) => <CopyFeedbackSample reducedMotion={reducedMotion} />,
};
