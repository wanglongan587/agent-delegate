// 输出独立的离线演示文件。保持脚本顺序与 index.html 一致。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const local = name => new URL(name, import.meta.url);
const read = name => readFileSync(local(name), 'utf8');
const html = read('index.html')
  .replace(/<link rel="stylesheet" href="([^"]+)" \/>/g, (_, file) => '<style>\n' + read(file) + '\n</style>')
  .replace(/<script src="([^"]+)"><\/script>/g, (_, file) => '<script>\n' + read(file) + '\n</script>');

mkdirSync(local('dist/'), { recursive: true });
writeFileSync(local('dist/Agent-Delegate.html'), html);
writeFileSync(local('dist/Agent-Output.html'), html.replace('<body>', '<body data-start="output">'));
