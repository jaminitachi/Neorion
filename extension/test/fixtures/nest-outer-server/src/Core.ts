import http from 'http';
import path from 'path';
import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '~/app.module';
import { staticOptions } from '~/helpers/staticAssets';

export default class Core {
  static async init(param: any, httpServer: http.Server, server: Express) {
    const nestApp = await NestFactory.create(AppModule, { bufferLogs: true, bodyParser: false });
    nestApp.getHttpAdapter().getInstance().disable('x-powered-by');
    nestApp.use((req: any, _res: any, next: any) => {
      req.clientIp = req.ip;
      next();
    });
    nestApp.use(cookieParser());
    await nestApp.init();
    const dashboardPath = process.env.DASHBOARD_URL ?? '/';
    server.use(express.static(path.join(__dirname, 'public'), staticOptions));
    if (dashboardPath.startsWith('http')) {
      server.get('/', (req, res) => {
        res.redirect(dashboardPath);
      });
    } else if (dashboardPath !== '/' && dashboardPath !== '') {
      const p = dashboardPath.endsWith('/') ? dashboardPath : `${dashboardPath}/`;
      server.get(`${p}*`, (req, res) => {
        res.sendFile(path.join(__dirname, 'ui', 'index.html'));
      });
    } else {
      server.get('/', (req, res, next) => {
        if (req.query.health !== undefined) return res.send('ok');
        return next();
      });
    }
    return nestApp.getHttpAdapter().getInstance();
  }
}
