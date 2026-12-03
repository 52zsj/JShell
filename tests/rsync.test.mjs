import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRsyncArgs,
  localPathVariants,
  buildSshCommand,
  parseProgressLine,
  summarizeRsyncError
} from '../src/shared/rsync.ts'

const host = {
  id: 'h1',
  name: 'demo',
  host: '10.0.0.5',
  port: 2222,
  username: 'jay',
  authType: 'password',
  createdAt: 0,
  updatedAt: 0
}

const plan = {
  direction: 'upload',
  source: { kind: 'local', path: '/Users/jay/app' },
  target: { kind: 'host', hostId: 'h1', path: '/var/www/app' },
  options: { deleteExtraneous: false, compress: true, exclude: '', retries: 2 }
}

test('解析 progress2 输出（rsync 3.1+）', () => {
  const parsed = parseProgressLine('    1.23M  45%   12.34MB/s    0:00:03 (xfr#1, to-chk=8/16)')
  assert.equal(parsed.percent, 45)
  assert.equal(parsed.speed, '12.34MB/s')
  assert.equal(parsed.eta, '0:00:03')
  assert.equal(parsed.transferred, Math.round(1.23 * 1024 ** 2))
})

test('解析 --progress 输出（rsync 2.6.9）', () => {
  const parsed = parseProgressLine('  12,345,678  82%    3.20MB/s    0:00:12')
  assert.equal(parsed.percent, 82)
  assert.equal(parsed.transferred, 12345678)
  assert.equal(parsed.speed, '3.20MB/s')
  assert.equal(parsed.eta, '0:00:12')
})

test('无百分比的行返回 null（普通日志不当作进度）', () => {
  assert.equal(parseProgressLine('sending incremental file list'), null)
  assert.equal(parseProgressLine(''), null)
})

test('参数包含断点续传与保护远端路径', () => {
  const args = buildRsyncArgs(plan, {
    capability: {
      available: true,
      version: '3.2.7',
      progress2: true,
      appendVerify: true,
      protectArgs: true,
      binary: 'rsync'
    },
    sshCommand: 'ssh -p 2222',
    source: '/Users/jay/app',
    target: 'jay@10.0.0.5:/var/www/app'
  })
  assert.ok(args.includes('--partial'))
  assert.ok(args.includes('--append-verify'))
  assert.ok(args.includes('--info=progress2'))
  assert.ok(args.includes('-s'))
  assert.ok(args.includes('-z'))
  assert.ok(args.includes('-e'))
  assert.equal(args.at(-1), 'jay@10.0.0.5:/var/www/app')
})

test('旧版 rsync 退化到逐文件进度，并支持 --delete/排除', () => {
  const args = buildRsyncArgs(
    { ...plan, options: { ...plan.options, deleteExtraneous: true, exclude: 'node_modules, *.log' } },
    {
      capability: {
        available: true,
        version: '2.6.9',
        progress2: false,
        appendVerify: false,
        protectArgs: false,
        binary: 'rsync'
      },
      source: '/a',
      target: '/b'
    }
  )
  assert.ok(args.includes('--progress'))
  // 2.6.9 既没有 --append-verify 也没有 --append：不能拿后者当降级方案
  assert.equal(args.includes('--append'), false)
  assert.equal(args.includes('--append-verify'), false)
  assert.equal(args.includes('-s'), false)
  assert.equal(args.includes('--info=progress2'), false)
  assert.ok(args.includes('--delete'))
  assert.equal(args.filter((item) => item === '--exclude').length, 2)
})

test('ssh 命令带端口、独立 known_hosts 与引号包裹的私钥路径', () => {
  const cmd = buildSshCommand(
    { ...host, authType: 'key', privateKeyPath: '/Users/jay/my key' },
    '/Users/jay/my key',
    '/tmp/js known_hosts'
  )
  assert.match(cmd, /^ssh -p 2222 /)
  assert.ok(cmd.includes('StrictHostKeyChecking=accept-new'))
  assert.ok(cmd.includes('UserKnownHostsFile="/tmp/js known_hosts"'))
  assert.ok(cmd.includes('-i "/Users/jay/my key"'))
})


test('远端没装 rsync 时给出中文结论而不是原始堆栈', () => {
  const raw =
    'bash: rsync: 未找到命令 rsync: connection unexpectedly closed (0 bytes received so far) [sender] ' +
    'rsync error: error in rsync protocol data stream (code 12) at /AppleInternal/Library/rsync/io.c(453) [sender=2.6.9]'
  const message = summarizeRsyncError(raw)
  assert.ok(message.includes('远端未安装 rsync'))
  assert.ok(message.includes('apt install rsync'))
  assert.equal(message.includes('AppleInternal'), false)
})

test('认证失败 / 超时 / 旧版本都能归类', () => {
  assert.ok(summarizeRsyncError('Permission denied (publickey).').includes('认证或权限不足'))
  assert.ok(summarizeRsyncError('ssh: connect to host a.com port 22: Connection timed out').includes('超时'))
  // 参数不被接受时不再笼统说「版本过旧」，要给出可执行的下一步
  // unknown option 才算"参数不被接受"，并点名具体参数
  const compat = summarizeRsyncError('rsync: --append-verify: unknown option')
  assert.ok(compat.includes('不认参数'), compat)
  assert.ok(compat.includes('--append-verify'), compat)
  assert.ok(compat.includes('SFTP'), compat)
})

test('未知错误被裁剪成一句话，不带编译路径', () => {
  const message = summarizeRsyncError(
    'rsync: something weird happened at /AppleInternal/Library/BuildRoots/x/rsync/io.c(12)'
  )
  assert.equal(message.startsWith('同步失败：'), true)
  assert.equal(message.includes('AppleInternal'), false)
  assert.ok(message.length <= 200)
})

test('兼容参数只带 2.6 也认识的旗标（Windows 上的旧 cwRsync）', () => {
  const plan = {
    source: '/a',
    target: '/b',
    options: { compress: true, deleteExtraneous: true, exclude: 'node_modules\n*.log', retries: 0 }
  }
  const capability = {
    available: true,
    version: '3.2.7',
    progress2: true,
    appendVerify: true,
    protectArgs: true,
    binary: 'rsync'
  }
  const args = buildRsyncArgs(plan, {
    capability,
    compat: true,
    sshCommand: 'ssh -p 22',
    source: '/a',
    target: '/b'
  })
  assert.ok(args.includes('--progress'))
  assert.ok(!args.includes('--info=progress2'))
  assert.ok(!args.includes('--append-verify'))
  assert.ok(!args.includes('-s'))
  assert.deepEqual(args.slice(-2), ['/a', '/b'])
  // 排除规则与压缩仍要保留，否则兼容模式下行为差别太大
  assert.ok(args.includes('-z'))
  assert.ok(args.includes('--exclude'))
})

test('按实测能力拼参数：老构建缺 --human-readable 时不带它', () => {
  const args = buildRsyncArgs(
    { source: '/a', target: '/b', options: { compress: false, deleteExtraneous: false, exclude: '', retries: 0 } },
    {
      capability: {
        available: true,
        version: '2.6.9',
        progress2: false,
        appendVerify: false,
        protectArgs: false,
        append: true,
        humanReadable: false,
        partial: true,
        binary: 'rsync'
      },
      source: '/a',
      target: '/b'
    }
  )
  assert.ok(args.includes('--append'))
  assert.equal(args.includes('--human-readable'), false)
  assert.ok(args.includes('--partial'))
  assert.ok(args.includes('--progress'))
})

test('第三档只保留 -a，确保任何 rsync 都能跑起来', () => {
  const args = buildRsyncArgs(
    { source: '/a', target: '/b', options: { compress: true, deleteExtraneous: true, exclude: 'x', retries: 0 } },
    {
      capability: {
        available: true,
        version: '2.6.9',
        progress2: false,
        appendVerify: false,
        protectArgs: false,
        binary: 'rsync'
      },
      compat: true,
      compatLevel: 2,
      sshCommand: 'ssh -p 22',
      source: '/a',
      target: '/b'
    }
  )
  assert.deepEqual(args, ['-a', '-e', 'ssh -p 22', '/a', '/b'])
})

test('`rsync -v` 那种用法错误不会被说成"版本过旧"', () => {
  const raw = [
    'rsync  version 3.5.1  protocol version 33',
    'Copyright (C) 1996-2026 by Andrew Tridgell, Wayne Davison, and others.',
    'Web site: https://rsync.samba.org/',
    'rsync error: syntax or usage error (code 1) at main.c(1860) [client=3.5.1]'
  ].join('\n')
  const message = summarizeRsyncError(raw)
  assert.ok(message.includes('路径或参数写法有问题'), message)
  assert.equal(message.includes('版本'), false, message)
  assert.ok(message.includes('syntax or usage error'), message)
})

test('Windows 本地路径给出三种写法', () => {
  assert.deepEqual(localPathVariants('C:\\Users\\Administrator\\a', 'win32'), [
    'C:\\Users\\Administrator\\a',
    'C:/Users/Administrator/a',
    '/cygdrive/c/Users/Administrator/a'
  ])
  assert.deepEqual(localPathVariants('D:/data/x', 'win32'), ['D:/data/x', '/cygdrive/d/data/x'])
  assert.deepEqual(localPathVariants('/var/www', 'win32'), ['/var/www'])
  assert.deepEqual(localPathVariants('C:\\a', 'darwin'), ['C:\\a'])
})
