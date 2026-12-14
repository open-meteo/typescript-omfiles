export function factory(load) {
  return async function create() {
    const binary = await load(new URL("./om_file_format.wasm", import.meta.url));
    const { instance } = await WebAssembly.instantiate(binary);
    const { memory, ...functions } = instance.exports;
    let heap = new Uint8Array(memory.buffer);
    let view = new DataView(memory.buffer);

    function refresh() {
      if (heap.byteLength === 0) {
        heap = new Uint8Array(memory.buffer);
        view = new DataView(memory.buffer);
      }
    }

    return {
      ...functions,
      get view() {
        refresh();
        return view;
      },
      get bytes() {
        refresh();
        return heap;
      },
    };
  };
}
