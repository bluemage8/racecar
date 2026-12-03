FROM nginx:alpine
COPY index.html style.css game.js /usr/share/nginx/html/
COPY lib /usr/share/nginx/html/lib
COPY assets /usr/share/nginx/html/assets
EXPOSE 80
