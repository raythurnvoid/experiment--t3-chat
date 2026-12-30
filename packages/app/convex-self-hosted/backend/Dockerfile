# The Convex backend image with jemalloc as its memory allocator. Keep the revision the same as the
# dashboard image in ../docker-compose.yml. Why jemalloc: see "Memory allocator" in ../README.md.
FROM ghcr.io/convex/convex-backend:26984c6a3edad03fda0d181642f0eb25b1107ed2
RUN apt-get update \
	&& apt-get install -y --no-install-recommends libjemalloc2 \
	&& rm -rf /var/lib/apt/lists/*
ENV LD_PRELOAD=/usr/lib/x86_64-linux-gnu/libjemalloc.so.2
