declare global {
  // ST 在全局挂载了这些依赖,这里只声明独立插件实际使用到的最小类型。
  // 刻意不声明原版柏宝书的公共 API/版本宏，避免两个插件的类型与全局名互相牵连。
  const $: any;
  const _: any;
  const toastr: any;
}

export {};
