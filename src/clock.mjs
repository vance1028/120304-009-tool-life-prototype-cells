// 合成逻辑时钟。场景资料显式带 at；终端手输未给 at 时由节点单调推进。
// 不接触任何真实设备时钟，全部为本地合成时间。
export class SyntheticClock {
  constructor(initial = 0) {
    this.now = initial;
  }

  tick(at) {
    if (at === undefined || at === null) {
      this.now += 1;
      return this.now;
    }
    if (!Number.isSafeInteger(at) || at < 0) {
      throw new Error('合成时钟只接受非负整数 at');
    }
    if (at < this.now) {
      throw new Error(`合成时钟不能回拨：at=${at} 早于当前 ${this.now}`);
    }
    this.now = at;
    return this.now;
  }

  peek() {
    return this.now;
  }
}
