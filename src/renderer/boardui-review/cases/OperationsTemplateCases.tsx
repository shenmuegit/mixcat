import { useState } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import { CollectionOverviewTemplateCase } from './CollectionOverviewTemplateCase';
import { DenseIssueTemplateCase } from './DenseIssueTemplateCase';
import './operations-template-cases.css';

const results = [
  '客户端发布检查', '文件命名规范', '通知样式核对', '素材来源索引',
  '产品更新纪要', '采集状态说明', '窄窗截图归档', '版本公告清单',
  '运行记录比对', '来源链接抽检', '成果预览说明', '图像原始回执',
  '工作区键盘记录', '项目导航核对', '表格分组比对', '会话移交明细',
  '本地资源清单', '旧编号备查', '成果交付摘要', '发布窗口复查',
];
const pageSize = 2;
const lastPage = Math.ceil(results.length / pageSize);

function NumberedPageCase() {
  const [page, setPage] = useState(5);
  const visiblePages = [...new Set([1, page - 1, page, page + 1, lastPage])].filter(number => number >= 1 && number <= lastPage);
  const offset = (page - 1) * pageSize;

  return <section className="operations-pagination operations-panel" aria-label="已保存成果分页">
    <h2>已保存成果</h2>
    <ul className="operations-page-results" aria-label="当前页成果">
      {results.slice(offset, offset + pageSize).map((title, index) => <li key={title}>
        <strong>{title}</strong>
        <span className="operations-id">RES-064-{String(offset + index + 1).padStart(2, '0')}</span>
      </li>)}
    </ul>
    <div className="operations-pagination-footer">
      <p className="operations-page-count" role="status">第 {page} 页，共 {lastPage} 页</p>
      <nav className="operations-page-controls" aria-label="成果页码">
        <button type="button" className="review-button operations-page-step" aria-label="上一页" aria-disabled={page === 1}
          onClick={() => setPage(current => Math.max(1, current - 1))}>
          <Icon name="back" size={14} /><span>上一页</span>
        </button>
        {visiblePages.flatMap((number, index) => {
          const button = <button type="button" key={number} className="review-button operations-page-number"
            aria-label={`第 ${number} 页`} aria-current={page === number ? 'page' : undefined}
            onClick={() => setPage(number)}>{number}</button>;
          return index > 0 && number - visiblePages[index - 1] > 1
            ? [<span key={`gap-${number}`} className="operations-page-gap" aria-hidden="true">…</span>, button]
            : [button];
        })}
        <button type="button" className="review-button operations-page-step" aria-label="下一页" aria-disabled={page === lastPage}
          onClick={() => setPage(current => Math.min(lastPage, current + 1))}>
          <span>下一页</span><Icon name="arrow" size={14} />
        </button>
      </nav>
    </div>
  </section>;
}

export const operationsTemplateCases: ReviewCase[] = [
  { entryId: 64, caseId: 'pagination', title: '数字分页', render: () => <NumberedPageCase /> },
  { entryId: 124, caseId: 'template-marketing', title: '采集成果概览',
    render: ({ reducedMotion }) => <CollectionOverviewTemplateCase reducedMotion={reducedMotion} /> },
  { entryId: 125, caseId: 'template-finance', title: '密集工作项筛选',
    render: ({ reducedMotion }) => <DenseIssueTemplateCase reducedMotion={reducedMotion} /> },
];
