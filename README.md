# img2text OCR 工作台

img2text 用于批量识别图片和 PDF，提取可复制的文字，以及每行文字在页面中的像素坐标。网页、REST API 和 MCP 工具共用一套本地 RapidOCR 推理服务，适合人工整理扫描件，以及将识别结果接入其他应用。

## 业务功能

- **网页识别**。选择或拖入多张图片和 PDF，按文件和页查看结果、复制当前页文本，或导出整批 JSON。
- **接口识别**。通过 REST API 上传文件，或通过 MCP 工具传入 Base64 编码的文件。结果按原文件名归组，包含全文、逐页文本、页面尺寸、行级坐标和置信度。
- **扫描件处理**。PDF 逐页渲染后进行 OCR，可处理扫描版和文字版 PDF。多帧图片按帧识别。
- **本地推理**。使用指定目录中的 RapidOCR 权重。默认选择可用的 NVIDIA CUDA GPU，CUDA 不可用时自动使用 CPU。

支持 JPEG、PNG、WebP、BMP、TIFF 和 PDF，同一批次可以混合上传。

| 上传限制 | 上限 |
| --- | --- |
| 批次文件数 | 20 个，同批文件名须唯一 |
| 文件大小 | 单文件 25 MiB，整批 100 MiB |
| PDF | 单文件 50 页 |
| 图片 | 单文件 50 帧，每帧 2400 万像素 |

## 使用方法

### Windows 源码运行

Windows 默认使用本机的 `nlp_env`（Python 3.10）。先确认 [configs/config.ini](configs/config.ini) 中的 `model_dir` 指向本机权重目录，再在项目目录执行以下 PowerShell 命令。

```powershell
& "$env:USERPROFILE\nlp_env\Scripts\python.exe" -m pip install -r requirements.txt
.\start.bat
```

### Linux 容器离线运行

`wheels/` 提供 `yydarren/audio2text-bin:v2.0-gpu` 镜像所需的 6 个 wheel，适用于 Linux x86_64 和 CPython 3.10。启动脚本复用镜像现有的 FastAPI、FastMCP 和 CUDA 12、cuDNN 9 等运行依赖。

将项目和 `wheels/` 复制到容器，把 RapidOCR 权重目录挂载到容器内，例如 `/models/rapidocr`，然后将 `model_dir` 改成该路径。通过宿主机发布端口访问时，将容器内的 `host` 设为 `0.0.0.0`。需要使用 NVIDIA GPU 时，创建容器时分配 GPU，例如 Docker 的 `--gpus all`。

在容器内的项目目录离线安装并检查依赖。这两条命令只安装和检查依赖。

```sh
sh start.sh --install-deps
sh start.sh --check-deps
```

将 `sh start.sh` 用作 OCR 服务的启动命令。脚本默认使用 `/opt/venv/bin/python`，并将 OCR 专用依赖目录 `/opt/img2text-deps` 加入进程的模块搜索路径。

### 访问网页

| 用途 | 默认入口 |
| --- | --- |
| OCR 工作台 | [http://127.0.0.1:8000/](http://127.0.0.1:8000/) |
| Swagger 接口文档 | [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs) |
| REST API | `POST /api/v1/ocr` |
| MCP Streamable HTTP | `http://127.0.0.1:8000/mcp/` |
| 服务存活检查 | `GET /healthz` |

打开工作台，选择或拖入文件，点击「开始识别」。识别完成后，在结果区切换文件和页码，可用「复制本页」获取文本，或点击「导出 JSON」保存所有文件的识别结果。

### 调用 REST API

向 `POST /api/v1/ocr` 发送 `multipart/form-data` 请求。每个文件都使用 `files` 字段。以下示例在 Linux 中使用 `curl`，在 Windows PowerShell 中可用 `curl.exe` 执行相同参数。

```sh
curl http://127.0.0.1:8000/api/v1/ocr \
  -F "files=@photo.png" \
  -F "files=@scan.pdf"
```

单文件和多文件请求使用相同的返回结构，`results` 的键为文件名。

```json
{
  "results": {
    "photo.png": {
      "status": "ok",
      "type": "image",
      "text": "示例文字",
      "pages": [
        {
          "page": 1,
          "width": 800,
          "height": 600,
          "text": "示例文字",
          "lines": [
            {
              "text": "示例文字",
              "box": [[22, 16], [141, 16], [141, 42], [22, 42]],
              "confidence": 0.987
            }
          ]
        }
      ]
    },
    "scan.pdf": {
      "status": "error",
      "code": "encrypted_pdf",
      "message": "PDF 已加密，请解密后上传。"
    }
  }
}
```

- `text` 在文件层汇总全文，在页面层表示当前页文本。`page` 从 1 开始，普通图片只返回一页。
- `width` 和 `height` 给出坐标对应的像素尺寸。`box` 是该行文字外框的四个 `[x, y]` 顶点，原点位于左上角，坐标向右、向下递增。`confidence` 是 0 至 1 的识别置信度。
- 图片坐标基于应用 EXIF 朝向后的图像。PDF 坐标基于页面渲染图，目标分辨率为 200 DPI，较大的页面等比缩放到最长边约 2400 像素。
- 空白页仍会返回，`text` 为空字符串，`lines` 为空数组。单个文件无法读取时，该文件返回 `status: "error"`，同批其他文件仍可返回结果。
- 同一个服务进程一次处理一个识别批次。已有批次运行时，新 REST 请求会收到 HTTP 429 和 `Retry-After`。请求体或批次总体积超限时返回 HTTP 413。

### 调用 MCP 工具

客户端选择 Streamable HTTP，连接 `http://127.0.0.1:8000/mcp/`，调用 `ocr_files`。参数 `files` 是文件列表，每项提供原文件名 `filename` 和标准 Base64 编码的文件内容 `content_base64`。工具返回与 REST API 一致的结构化结果。

```python
import asyncio
from base64 import b64encode
from pathlib import Path

from fastmcp import Client


async def main():
    files = [
        {"filename": path.name, "content_base64": b64encode(path.read_bytes()).decode("ascii")}
        for path in (Path("photo.png"), Path("scan.pdf"))
    ]
    async with Client("http://127.0.0.1:8000/mcp/") as client:
        result = await client.call_tool("ocr_files", {"files": files})
        print(result.structured_content)


asyncio.run(main())
```

如果客户端通过系统代理访问网络，将 `127.0.0.1` 和 `localhost` 加入客户端的 `NO_PROXY`。

## 主要配置

配置文件是 [configs/config.ini](configs/config.ini)。源码运行时从项目目录读取，PyInstaller 打包后从可执行文件所在目录读取。相对模型路径使用相同的基准目录。

| 配置项 | 默认值 | 用途 |
| --- | --- | --- |
| `[server] host` | `127.0.0.1` | 服务监听地址。仅在本机访问时使用默认值，通过容器端口映射访问时可设为 `0.0.0.0`。 |
| `[server] port` | `8000` | 网页、REST API 和 MCP 共用的监听端口。 |
| `[server] cors_origins` | 空 | 可访问 API 的浏览器跨域来源，多个来源用英文逗号分隔。网页与 API 同源时可留空。 |
| `[ocr] model_dir` | `D:\weights\pockerAIServer\rapidocr` | 三份本地模型权重所在目录。Linux 容器中应填写容器内的挂载路径。 |
| `[ocr] device` | `auto` | 自动选择 CUDA 或 CPU。设为 `cpu` 可固定使用 CPU。 |
| `[ocr] cpu_threads` | `4` | ONNX Runtime 单算子内部使用的 CPU 线程数。 |

### 模型目录

`model_dir` 指向包含以下三份 ONNX 权重的目录。服务在首次处理有效文件时加载模型。

| 权重文件 | 用途 |
| --- | --- |
| `ch_PP-OCRv4_det_infer.onnx` | 检测图像中的文字区域。 |
| `ch_ppocr_mobile_v2.0_cls_infer.onnx` | 判断文字方向。 |
| `ch_PP-OCRv4_rec_infer.onnx` | 识别文字区域中的内容。 |

### GPU 和 CPU 切换

`device = auto` 时，三个识别会话均成功启用 CUDA 后才使用 GPU。CUDA 初始化失败或推理失败时，当前任务继续使用 CPU，推理失败的页面会用 CPU 重试。该进程后续继续使用 CPU，重启后重新检测设备。

查看首次识别时的服务日志，`OCR inference is using CUDA.` 表示使用 GPU，`OCR inference is using CPU.` 表示使用 CPU。`sh start.sh --check-deps` 显示 ONNX Runtime 提供的后端，实际设备以模型加载日志为准。

Windows 默认安装 CPU 版 ONNX Runtime。本机已有可用的 CUDA 12 和 cuDNN 9 时，可安装 GPU 版到独立目录。`start.bat` 会优先加载该目录。 [ONNX Runtime CUDA 运行要求](https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html)

```powershell
& "$env:USERPROFILE\nlp_env\Scripts\python.exe" -m pip install --no-deps --upgrade --target .gpu-runtime onnxruntime-gpu==1.23.2
```

### 启动脚本环境变量

| 变量 | 用途 |
| --- | --- |
| `IMG2TEXT_PYTHON` | 指定 Python 解释器。Windows 默认使用 `%USERPROFILE%\nlp_env\Scripts\python.exe`，Linux 启动脚本默认使用 `/opt/venv/bin/python`。 |
| `IMG2TEXT_DEPS_DIR` | 指定 Linux 启动脚本的 OCR 依赖目录，默认为 `/opt/img2text-deps`。 |

## PyInstaller 打包与部署

Linux 容器内先完成离线依赖安装，再在项目目录打包。`--contents-directory .` 将网页和配置直接放在可执行文件旁边。 [PyInstaller 打包选项](https://pyinstaller.org/en/stable/usage.html#what-to-generate)

```sh
sh start.sh --check-deps &&
PYTHONPATH="/opt/img2text-deps${PYTHONPATH:+:$PYTHONPATH}" \
/opt/venv/bin/python -m PyInstaller \
  --onedir --contents-directory . --name img2text --paths "$PWD" \
  --add-data "ui:ui" --add-data "configs:configs" \
  --add-binary "/opt/img2text-deps/opencv_python_headless.libs:opencv_python_headless.libs" \
  --collect-submodules uvicorn --collect-all fastmcp --copy-metadata fastmcp \
  --collect-data mcp --collect-data docket --collect-all burner_redis \
  --collect-data rapidocr_onnxruntime --collect-binaries onnxruntime \
  --collect-data pypdfium2 --collect-all pypdfium2_raw \
  app/main.py
```

部署目录包时复制完整的 `dist/img2text/`。采用默认目录布局或单文件打包时，将 `ui/` 和 `configs/` 复制到可执行文件旁边。Linux 容器中可执行 `sh start.sh --run-bundle ./dist/img2text/img2text`，由脚本加载镜像内的 CUDA 库并运行打包后的程序。 [PyInstaller 运行时路径说明](https://pyinstaller.org/en/stable/runtime-information.html)

## 工程结构

第一次读代码，建议从[源码阅读指南](docs/源码阅读指南.md)开始。指南用一张图片和一份双页 PDF 串起网页提交、接口校验、模型推理和文字层预览，并列出建议的断点与回归测试。

| 路径 | 职责 |
| --- | --- |
| `app/main.py` | 提供网页、Swagger、REST API 和 MCP 入口，处理请求校验与返回。 |
| `app/contracts.py` | 定义批次输入、校验规则、文件错误和返回模型。 |
| `app/ocr.py` | 管理批次锁和推理引擎，逐文件、逐页识别并还原坐标。 |
| `app/pages.py` | 渲染 PDF、解码图片帧并准备模型所需的像素数组。 |
| `app/settings.py` | 加载配置，定位网页、配置文件和相对模型路径。 |
| `ui/app.js`、`ui/results.js` | 分别管理上传队列与识别请求、结果展示与导出。 |
| `ui/camera-capture.js`、`ui/page-preview.js`、`ui/image-preview-worker.js` | 管理拍照、页面预览和图片帧解码。 |
| `tests/` | 接口、识别流程和配置回归测试，可用 `python -m unittest discover -s tests -v` 运行。 |
| `configs/` | 服务监听和 OCR 模型配置。 |
| `wheels/` | Linux 容器离线安装所需的 Python wheel。 |
| `start.bat`、`start.sh` | Windows 启动，以及 Linux 依赖安装、检查和启动。 |

## 常见问题

- **容器报 `libGL.so.1` 缺失**。如果报错中的 `cv2` 来自 `/opt/venv/lib/python3.10/site-packages`，执行 `sh start.sh --install-deps` 并使用 `sh start.sh` 启动。检查时 OpenCV 应从 `/opt/img2text-deps/cv2/` 导入。 [OpenCV 无界面版本说明](https://pypi.org/project/opencv-python-headless/4.12.0.88/)
- **首次识别提示模型加载失败**。检查 `model_dir` 是否指向程序实际可读的目录，并确认三份 ONNX 文件齐全。容器内使用挂载后的 Linux 路径。
