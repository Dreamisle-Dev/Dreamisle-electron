// passthrough 模式的弱网自愈：不落盘时无法像缓存路径那样"从头再下一遍"，
// 只能在字节流层面按 Range 从已发出的位置续传。
// 这里刻意做成纯函数式、依赖注入（openUpstream / refreshUpstream），
// 不 import electron，便于在 Node 里直接单测。

const DEFAULT_BACKOFF_MS = [400, 800, 1500, 2500, 4000, 6000, 8000];

/** 从 `bytes 1000-1999/5000` 里取出起始偏移；拿不到时返回 0。 */
export function parseContentRangeStart(contentRange) {
  if (typeof contentRange !== 'string') return 0;
  const m = /bytes\s+(\d+)\s*-/i.exec(contentRange);
  if (!m) return 0;
  const start = Number(m[1]);
  return Number.isInteger(start) && start > 0 ? start : 0;
}

/**
 * 把上游音频响应包成可自愈的 ReadableStream。
 *
 * @param {object} opts
 * @param {Response} opts.initialUpstream 首个已成功的上游响应（其 body 已开始消费前的状态）
 * @param {number} [opts.initialOffset] 首个响应体在整首歌里的起始字节偏移（Range 响应才有）
 * @param {(rangeHeader: string|null, signal: AbortSignal) => Promise<Response>} opts.openUpstream
 *        按 Range 重新发起请求
 * @param {() => Promise<boolean>} [opts.refreshUpstream]
 *        直链过期（403/410）时刷新一次解析结果；返回是否成功
 * @param {AbortSignal} [opts.signal] 播放器侧取消信号
 * @param {number} [opts.idleTimeoutMs] 单次读超时（判定断流），生产值 6000
 * @param {number} [opts.connectTimeoutMs] 单次重连（连上+拿到响应头）的上限
 * @param {number} [opts.maxStallMs] 连续无新字节的最长容忍时间，超时则判定恢复失败
 * @param {number[]} [opts.backoffMs] 重连退避序列
 * @returns {ReadableStream<Uint8Array>}
 */
export function createResumableBody({
  initialUpstream,
  initialOffset = 0,
  openUpstream,
  refreshUpstream,
  signal,
  idleTimeoutMs = 6000,
  connectTimeoutMs = 15000,
  maxStallMs = 45000,
  backoffMs = DEFAULT_BACKOFF_MS,
}) {
  const base = Number.isInteger(initialOffset) && initialOffset > 0 ? initialOffset : 0;
  let reader = initialUpstream.body.getReader();
  let delivered = 0;
  let attempt = 0;
  let lastProgressAt = Date.now();
  let finished = false;

  const cancelReader = () => {
    try {
      reader.cancel();
    } catch {}
  };

  // 播放器侧取消（切歌/拖动/关窗）时立刻断开上游，避免 pull 永远挂在 pending read 上
  const ABORTED = Symbol('aborted');
  const abortPromise = signal
    ? new Promise((resolve) => {
        if (signal.aborted) resolve(ABORTED);
        else signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
      })
    : null;

  if (signal) {
    if (signal.aborted) {
      finished = true;
      cancelReader();
    } else {
      signal.addEventListener(
        'abort',
        () => {
          finished = true;
          cancelReader();
        },
        { once: true }
      );
    }
  }

  const sleep = (ms) =>
    new Promise((resolve) => {
      if (!signal) {
        setTimeout(resolve, ms);
        return;
      }
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        resolve();
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });

  // 单次读取加空闲超时：上游静默（不报错也不给数据）时也要能判定断流
  async function readChunk() {
    const ac = new AbortController();
    const onAbort = () => {
      cancelReader();
    };
    ac.signal.addEventListener('abort', onAbort, { once: true });
    let timer = null;
    // cancelReader() 会让挂起的 read() 以 { done: true } 落定，
    // 必须用 timedOut 区分"被超时取消"和"上游真的读完了"，否则会把断流当成长度截断的完整文件。
    let timedOut = false;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
        reject(Object.assign(new Error('Audio stream stalled'), { code: 'TIMEOUT' }));
      }, idleTimeoutMs);
    });
    try {
      // 超时后原来的 read() 仍可能落定，先挂一个空 catch，避免未处理的 rejection
      const readPromise = reader.read();
      readPromise.catch(() => {});
      const result = await Promise.race([readPromise, timeout]);
      if (timedOut) throw Object.assign(new Error('Audio stream stalled'), { code: 'TIMEOUT' });
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      ac.signal.removeEventListener('abort', onAbort);
    }
  }

  // 重连本身也要有上限：连接层级被卡住（例如连接池耗尽）时不能无限等，
  // 否则播放器会一直挂在缓冲态且连失败提示都弹不出来。
  async function openUpstreamBounded(rangeHeader) {
    let timer = null;
    let timedOut = false;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, connectTimeoutMs);
    });
    const pending = openUpstream(rangeHeader, signal);
    // 只有"已经超时放弃"的那次请求才需要收掉迟到的响应体，成功的那次交给调用方消费
    pending
      .then((res) => {
        if (timedOut) res?.body?.cancel?.();
      })
      .catch(() => {});
    try {
      return await Promise.race([pending, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 续传：从 base + delivered 处继续；403/410 时先刷新直链再试一次
  async function reconnect() {
    const offset = base + delivered;
    const rangeHeader = offset > 0 ? `bytes=${offset}-` : null;

    for (let hop = 0; hop < 2; hop++) {
      let res;
      try {
        res = await openUpstreamBounded(rangeHeader);
      } catch {
        return false;
      }
      if (!res) return false;
      if ((res.status === 403 || res.status === 410) && hop === 0 && refreshUpstream) {
        try {
          res.body?.cancel?.();
        } catch {}
        const refreshed = await refreshUpstream().catch(() => false);
        if (!refreshed) return false;
        continue;
      }

      if (!res.ok && res.status !== 206) {
        try {
          res.body?.cancel?.();
        } catch {}
        return false;
      }

      // 服务器忽略了 Range 而返回 200：此时体又从头开始，拼接必然损坏音频，只能放弃
      if (offset > 0 && res.status !== 206) {
        try {
          res.body?.cancel?.();
        } catch {}
        return false;
      }

      if (!res.body || typeof res.body.getReader !== 'function') return false;
      reader = res.body.getReader();
      return true;
    }

    return false;
  }

  const closeQuietly = (controller) => {
    finished = true;
    try {
      controller.close();
    } catch {}
  };

  const failQuietly = (controller, err) => {
    finished = true;
    try {
      controller.error(err);
    } catch {}
  };

  return new ReadableStream({
    async pull(controller) {
      if (finished) {
        closeQuietly(controller);
        return;
      }

      for (;;) {
        if (finished || signal?.aborted) {
          closeQuietly(controller);
          return;
        }

        let result;
        try {
          // 与取消信号赛跑：上游 read 万一不响应 cancel，也不会把播放器挂住
          const readPromise = readChunk();
          readPromise.catch(() => {});
          result = abortPromise
            ? await Promise.race([readPromise, abortPromise])
            : await readPromise;
        } catch (err) {
          // 等待期间被取消：直接收尾，不再重连
          if (finished || signal?.aborted) {
            closeQuietly(controller);
            return;
          }
          if (Date.now() - lastProgressAt >= maxStallMs) {
            failQuietly(controller, err);
            return;
          }
          const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)];
          attempt++;
          await sleep(delay);
          if (finished || signal?.aborted) {
            closeQuietly(controller);
            return;
          }
          if (!(await reconnect())) {
            failQuietly(controller, err);
            return;
          }
          continue;
        }

        if (finished) return;

        if (result === ABORTED) {
          closeQuietly(controller);
          return;
        }

        if (result.done) {
          closeQuietly(controller);
          return;
        }

        const value = result.value;
        if (value && value.byteLength > 0) {
          delivered += value.byteLength;
          lastProgressAt = Date.now();
          attempt = 0;
          try {
            controller.enqueue(value);
          } catch {
            finished = true;
            return;
          }
          return;
        }
      }
    },
    cancel() {
      finished = true;
      cancelReader();
    },
  });
}
