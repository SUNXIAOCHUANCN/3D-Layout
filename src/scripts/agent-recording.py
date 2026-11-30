"""HTTP client for DeepSeek Harness; Python standard library only."""
import argparse
import json
import time
import urllib.request
import urllib.error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['start', 'tool', 'stop', 'status', 'command'])
    parser.add_argument('--url', default='http://127.0.0.1:5173')
    parser.add_argument('--json', default='{}', help='JSON request body; use --file for complex input')
    parser.add_argument('--file', help='UTF-8 JSON request body file')
    parser.add_argument('--timeout', type=float, default=120)
    args = parser.parse_args()

    def request(path, body=None):
        data = None if body is None else json.dumps(body).encode('utf-8')
        req = urllib.request.Request(args.url.rstrip('/') + '/api/agent-recording/' + path, data=data,
                                     headers={'Content-Type': 'application/json', 'X-Layout-Client': '1'})
        try:
            with urllib.request.urlopen(req, timeout=35) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            raise RuntimeError(error.read().decode('utf-8')) from error

    if args.file:
        with open(args.file, encoding='utf-8-sig') as stream:
            body = json.load(stream)
    else:
        body = json.loads(args.json)
    if args.action == 'status':
        result = request('status')
    else:
        command = request('commands/' + body['commandId']) if args.action == 'command' else request(args.action, body)
        print(json.dumps({'commandId': command['commandId']}, ensure_ascii=False), flush=True)
        deadline = time.monotonic() + args.timeout
        while command['status'] in ['pending', 'running']:
            if time.monotonic() > deadline:
                raise RuntimeError('等待超时；请用 command 查询上述 commandId，勿重复提交编辑')
            time.sleep(0.3)
            command = request('commands/' + command['commandId'])
        if command['status'] == 'failed':
            raise RuntimeError(command.get('error', '命令失败'))
        result = command['result']
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
