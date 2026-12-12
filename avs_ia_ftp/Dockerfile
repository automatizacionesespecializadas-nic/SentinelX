FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    FTP_ROOT=/data/ftp

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY avs_ia_ftp_receiver.py /app/avs_ia_ftp_receiver.py
RUN mkdir -p /data/ftp
EXPOSE 21/tcp 30000-30020/tcp
CMD ["python", "/app/avs_ia_ftp_receiver.py"]
