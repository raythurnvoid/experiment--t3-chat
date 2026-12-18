# The Convex backend image with jemalloc as its memory allocator. Keep the revision the same as the
# dashboard image in ../docker-compose.yml. Why jemalloc: see "Memory allocator" in ../README.md.
FROM ghcr.io/convex/convex-backend:a65a9f59bff47b91d0c7e14a9c5c84cf93d7e980
RUN apt-get update \
	&& apt-get install -y --no-install-recommends libjemalloc2 \
	&& rm -rf /var/lib/apt/lists/*
ENV LD_PRELOAD=/usr/lib/x86_64-linux-gnu/libjemalloc.so.2
