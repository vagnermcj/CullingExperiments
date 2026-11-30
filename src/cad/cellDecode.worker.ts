import { cellTransferList, decodeChunk } from './cellDecode'

interface Job {
  id: number
  buf: ArrayBuffer
  deflated: boolean
}

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<Job>) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

scope.onmessage = ({ data: { id, buf, deflated } }) => {
  decodeChunk(buf, deflated)
    .then((cell) => scope.postMessage({ id, cell }, cellTransferList(cell)))
    .catch((error: unknown) => scope.postMessage({ id, error: String(error) }))
}
