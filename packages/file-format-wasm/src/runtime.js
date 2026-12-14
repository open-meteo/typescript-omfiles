// Keep the raw module interface used by existing file-reader releases.
export function factory(load) {
  return async function OmFileFormat(options = {}) {
    const url = new URL("./om_file_format.wasm", import.meta.url);
    const binary =
      options.wasmBinary ??
      (await load(options.locateFile ? options.locateFile("om_file_format.wasm", new URL(".", url).href) : url));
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

    const module = {
      get view() {
        refresh();
        return view;
      },
      get HEAPU8() {
        refresh();
        return heap;
      },
      getValue(ptr, type = "i8") {
        refresh();
        switch (type) {
          case "i1":
          case "i8":
            return view.getInt8(ptr);
          case "i16":
            return view.getInt16(ptr, true);
          case "i32":
            return view.getInt32(ptr, true);
          case "i64":
            return view.getBigInt64(ptr, true);
          case "float":
            return view.getFloat32(ptr, true);
          case "double":
            return view.getFloat64(ptr, true);
          default:
            if (type.endsWith("*")) return view.getUint32(ptr, true);
            throw new TypeError(`Unknown memory type: ${type}`);
        }
      },
      setValue(ptr, value, type = "i8") {
        refresh();
        switch (type) {
          case "i1":
          case "i8":
            return view.setInt8(ptr, value);
          case "i16":
            return view.setInt16(ptr, value, true);
          case "i32":
            return view.setInt32(ptr, value, true);
          case "i64":
            return view.setBigInt64(ptr, BigInt(value), true);
          case "float":
            return view.setFloat32(ptr, value, true);
          case "double":
            return view.setFloat64(ptr, value, true);
          default:
            if (type.endsWith("*")) return view.setUint32(ptr, value, true);
            throw new TypeError(`Unknown memory type: ${type}`);
        }
      },
      calledRun: true,
    };
    for (const [name, fn] of Object.entries(functions)) module["_" + name] = fn;
    options.onRuntimeInitialized?.call(module);
    return module;
  };
}
