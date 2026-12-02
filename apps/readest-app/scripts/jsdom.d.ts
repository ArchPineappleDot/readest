// jsdom 没有自带类型（也未安装 @types/jsdom），这里只声明脚本用到的部分
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string);
    readonly window: Window & typeof globalThis;
  }
}
