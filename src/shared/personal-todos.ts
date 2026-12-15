export type PersonalTodo = {
  id: string;
  title: string;
  status: 'todo' | 'doing' | 'done';
  dueDate: string | null;
  priority: 'P0' | 'P1' | 'P2' | null;
  category: '工作' | '学习' | '日常' | null;
};
