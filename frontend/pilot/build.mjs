// Separate entry point for the pilot. Production build/watch never resolve Vue.
import { build } from 'esbuild';
import { parse, compileScript } from '@vue/compiler-sfc';
import { copyFile, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const [variant, output, source = frontend] = process.argv.slice(2);
const vue = {
  name: 'sidebar-vue',
  setup(builder) {
    builder.onResolve({filter: /^\.\/sidebar\.js$/}, args => {
      if (args.importer === resolve(frontend, 'src/sessions/view.js')) {
        return {path: resolve(frontend, 'pilot/sidebar.js')};
      }
    });
    builder.onLoad({filter: /\.vue$/}, async ({path}) => {
      const {descriptor, errors} = parse(await readFile(path, 'utf8'), {filename: path});
      if (errors.length) throw errors[0];
      const compiled = compileScript(descriptor, {id: basename(path), isProd: true, inlineTemplate: true});
      return {contents: compiled.content, loader: 'js'};
    });
  },
};

const result = await build({
  entryPoints: [join(source, 'src/main.js')],
  nodePaths: [join(frontend, 'node_modules')],
  bundle: true, minify: true, metafile: true, loader: {'.png': 'dataurl'},
  outfile: join(output, 'main.js'),
  define: {__VUE_OPTIONS_API__: 'false', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false'},
  plugins: variant === 'vue' ? [vue] : [],
});
const inputs = Object.keys(result.metafile.inputs);
if (inputs.some(path => path.endsWith('SessionRow.vue')) !== (variant === 'vue')) {
  throw new Error('Unexpected sidebar renderer in ' + variant);
}
await copyFile(join(source, 'src/index.html'), join(output, 'index.html'));
