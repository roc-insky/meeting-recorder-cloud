"""本机开发入口：python cloud_dev.py

在 127.0.0.1 上启动云端 API（cloud.app.create_app），并同源托管浏览器前端 web/cloud/。
点击“开始录音”后由浏览器 getUserMedia/MediaRecorder 采集，分片上传到 /api/cloud/...，
不会打开本机麦克风（与 web.py 的本机录音控制台是两套程序）。

另外默认起一个开发用的会后转写 worker（dev_worker.py：本机 mlx-whisper），
录音封存后前端入队 tasks/final，worker 出稿并让工作台中栏显示文字稿。
CLOUD_DEV_WORKER=0 可关掉；生产 worker 与 deploy/cloud/model-manifest.json 不受影响。

仅用于开发：使用 fake_test 身份提供方、非 Secure Cookie；生产环境仍会被 Settings 拒绝启动。
数据库默认用本机 Homebrew 的 postgresql@16（127.0.0.1:5432/cloud_local，随 brew services 自启），
可用 CLOUD_DATABASE_URL 覆盖；本机原来的隔离集群 55432 已停用。
"""
import os
import sys
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent
WEB_DIR = PROJECT_DIR / "web" / "cloud"
DATA_DIR = PROJECT_DIR / ".cloud-dev"

DEFAULTS = {
    # 55432 的隔离集群已经不在了，默认连 brew 实例里的 cloud_local（开发数据都在这里）。
    "CLOUD_DATABASE_URL": "postgresql+psycopg://mima0000@127.0.0.1:5432/cloud_local",
    "CLOUD_SECRET_KEY": "dev-only-secret-key-not-for-production-0123456789",
    "CLOUD_ENVIRONMENT": "development",
    # 声纹样本/向量的 AES-GCM 密钥（32 字节 base64url）。没有它 POST /voiceprints 直接 503
    # voiceprint_key_missing；仅开发用，生产由 deploy/cloud/compose.yml 强制提供真实密钥。
    "CLOUD_VOICEPRINT_KEY": "ZGV2LW9ubHktdm9pY2VwcmludC1rZXktMDEyMzQ1Njc",
    # 未校准的开发阈值：会后把说话人聚类和已登记声纹比对，达到 high 写真名，
    # 达到 low 写“疑似名字”。生产必须由部署显式提供校准后的阈值，不能沿用。
    "CLOUD_VOICEPRINT_HIGH_THRESHOLD": "0.5",
    "CLOUD_VOICEPRINT_LOW_THRESHOLD": "0.35",
    "CLOUD_AUTH_PROVIDER": "fake_test",
    "CLOUD_COOKIE_SECURE": "false",     # http://127.0.0.1 上 Secure Cookie 不会被浏览器保存
    "CLOUD_HOST": "127.0.0.1",
    "CLOUD_PORT": "8300",
    "CLOUD_OBJECTS_DIR": str(DATA_DIR / "objects"),
    "CLOUD_PRIVACY_AUDIT_PATH": str(DATA_DIR / "privacy-audit.jsonl"),
}


def build_app():
    for key, value in DEFAULTS.items():
        os.environ.setdefault(key, value)
    DATA_DIR.mkdir(mode=0o750, exist_ok=True)

    from fastapi.staticfiles import StaticFiles

    from cloud.app import create_app
    from cloud.settings import Settings

    app = create_app(Settings.from_env())
    # 实时转写（仅开发）：浏览器把 PCM 发到 /api/dev-live/*，用本机 VAD + mlx-whisper 转写。
    # 必须在静态挂载之前注册；生产 cloud/ 不导入 dev_live。
    sys.path.insert(0, str(PROJECT_DIR))
    import dev_live

    app.include_router(dev_live.router)
    # The browser asks /api/cloud/capabilities before offering live
    # transcription; only this development entrypoint turns it on. The path
    # lets the recorder use whichever router the deployment actually mounted.
    app.state.live_transcription = True
    app.state.live_path = "/api/dev-live"
    dev_live.warm_up_async()
    # 会后转写（仅开发）：本机 mlx-whisper 当 adapter 轮询任务队列，封存并入队后出稿。
    # CLOUD_DEV_WORKER=0 可关掉。生产 worker（cloud/worker.py）与 model-manifest 未改动。
    if os.environ.get("CLOUD_DEV_WORKER", "1") != "0":
        import dev_worker

        dev_worker.start_background()
    # 必须在所有 /api/cloud 路由之后挂载：路由先匹配，其余路径落到静态前端。
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="cloud-web")
    return app


def main() -> int:
    import uvicorn

    app = build_app()
    settings = app.state.settings
    print(f"云端会议工作台（浏览器录音）：http://{settings.host}:{settings.port}/")
    uvicorn.run(app, host=settings.host, port=settings.port, workers=1, reload=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
