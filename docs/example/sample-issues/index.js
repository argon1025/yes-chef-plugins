const issue = {
  type: 'object',
  properties: {
    key: { type: 'string', title: '%field.key%' },
    summary: { type: 'string', title: '%field.summary%' },
  },
  required: ['key', 'summary'],
};

export default {
  sources: {
    open: {
      name: '%source.open%',
      output: issue,
      items() {
        const data = { key: 'DEMO-42', summary: '검색 결과 누락' };
        return [{ id: data.key, title: data.summary, data }];
      },
    },
  },
  nodes: {
    'set-title': {
      name: '%node.set-title%',
      input: issue,
      output: {
        type: 'object',
        properties: { title: { type: 'string', title: '%field.title%' } },
        required: ['title'],
      },
      async execute({ input }, ctx) {
        const title = `[${input.key}] ${input.summary}`;
        await ctx.updateTask({ title });
        return { title };
      },
    },
  },
};
