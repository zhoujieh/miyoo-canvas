import React from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { ToggleButton, ToggleButtonGroup } from '@astryxdesign/core/ToggleButton';
import {
  Badge,
  Divider,
  Heading,
  Icon,
  KeyValueRow,
  Link,
  Price,
  ProductLine,
  ShopButton,
  ShopCard,
  ShopRadioGroup,
  ShopShell,
  StatusBlock,
  StepperControl,
  Text,
} from './components.jsx';

const HOME_CATEGORIES = ['咖啡豆', '器具', '杯具', '礼盒', '周边', '新品', '热销', '折扣', '会员', '更多'];

const HOME_PRODUCTS = [
  { href: '/product.html', image: 'images/coffee-gift-box.jpg', alt: '精装咖啡礼盒', name: '精装咖啡礼盒', price: '128.00', tag: { label: '热销', variant: 'error' } },
  { href: '/product.html', image: 'images/ceramic-dripper.jpg', alt: '手冲陶瓷滤杯', name: '手冲陶瓷滤杯', price: '40.00' },
  { href: '/product.html?token=demo-token-ok', image: 'images/pour-over-kettle.jpg', alt: '限定手冲壶', name: '限定手冲壶', price: '199.00', tag: { label: '新品', variant: 'warning' } },
  { href: '/product.html', image: 'images/thermos-bottle.jpg', alt: '保温杯', name: '保温杯 480ml', price: '89.00' },
  { href: '/product.html', image: 'images/drip-bag.jpg', alt: '挂耳咖啡', name: '挂耳咖啡 30 包', price: '69.00', tag: { label: '热销', variant: 'error' } },
  { href: '/product.html', image: 'images/ground-coffee.jpg', alt: '研磨咖啡豆', name: '研磨咖啡豆 500g', price: '98.00' },
  { href: '/product.html', image: 'images/electric-grinder.jpg', alt: '电动磨豆机', name: '电动磨豆机', price: '259.00' },
  { href: '/product.html', image: 'images/french-press.jpg', alt: '法压壶', name: '法压壶 600ml', price: '79.00', tag: { label: '新品', variant: 'warning' } },
  { href: '/product.html', image: 'images/cup-saucer.jpg', alt: '咖啡杯碟套装', name: '咖啡杯碟套装', price: '58.00' },
  { href: '/product.html', image: 'images/single-origin-beans.jpg', alt: '耶加雪菲', name: '耶加雪菲单品豆', price: '118.00', tag: { label: '热销', variant: 'error' } },
];

export function HomePage() {
  return (
    <ShopShell
      title="演示商城"
      headerContent={
        <>
          <Text as="span" size="lg" weight="bold" color="accent">演示商城</Text>
          <div className="search">
            <Icon name="search" size="xs" />
            <span>搜索商品</span>
          </div>
        </>
      }
      mainStyle={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 24px)' }}
    >
      <section className="hero">
        <Heading level={2} size="xl" weight="bold" color="inherit">咖啡节</Heading>
        <Text color="inherit" size="sm">精选好物 · 满 199 减 20</Text>
      </section>
      <nav className="cats">
        {HOME_CATEGORIES.map(cat => (
          <a key={cat} href="/home.html">
            <i />
            <span>{cat}</span>
          </a>
        ))}
      </nav>
      <section className="grid">
        {HOME_PRODUCTS.map(item => (
          <a key={item.name} className="product" href={item.href}>
            <img className="thumb" src={item.image} alt={item.alt} />
            <div className="name clamp2">{item.name}</div>
            <div className="row between">
              <Price value={item.price} />
              {item.tag ? <Badge label={item.tag.label} variant={item.tag.variant} /> : null}
            </div>
          </a>
        ))}
      </section>
    </ShopShell>
  );
}

export function ProductPage() {
  return (
    <ShopShell
      title="商品详情"
      back
      narrow
      dock={
        <>
          <ShopButton label="购物车" variant="secondary" href="/cart.html" grow />
          <ShopButton label="加入购物车" variant="primary" href="/cart.html" grow data-testid="add-to-cart" />
        </>
      }
    >
      <img className="thumb lg" src="images/coffee-gift-box.jpg" alt="精装咖啡礼盒" />
      <ShopCard>
        <div className="row between">
          <Price value="128.00" size={24} />
          <Text color="secondary" size="sm" hasStrikethrough>¥168.00</Text>
        </div>
        <Heading level={2} size="base" weight="bold">精装咖啡礼盒 深烘 8 袋装</Heading>
        <div className="sep">
          <Badge label="包邮" variant="neutral" />
          <Badge label="七天无理由" variant="neutral" />
          <Badge label="满 199 减 20" variant="error" />
        </div>
      </ShopCard>
      <ShopCard title="相关推荐">
        <ProductLine
          href="/product.html?level=3"
          testId="next-layer"
          image="images/ceramic-dripper.jpg"
          alt="手冲陶瓷滤杯"
          name="手冲陶瓷滤杯"
          price="40.00"
          trailing={<Text color="accent" weight="semibold" size="sm">看了又看 ›</Text>}
        />
      </ShopCard>
    </ShopShell>
  );
}

export function CartPage() {
  return (
    <ShopShell
      title="购物车"
      action={{ label: '管理', href: '/addresses.html' }}
      dock={
        <>
          <div className="total">
            合计 <Price value="168.00" />
          </div>
          <ShopButton label="去结算" variant="primary" href="/shipping.html" />
        </>
      }
    >
      <Banner status="info" title="{{promo}}" />
      <ShopCard>
        <ProductLine
          image="images/coffee-gift-box.jpg"
          alt="精装咖啡礼盒"
          name="精装咖啡礼盒"
          spec="深烘 · 8 袋装"
          price="128.00"
          trailing={<StepperControl value={1} />}
        />
        <Divider />
        <ProductLine
          image="images/ceramic-dripper.jpg"
          alt="手冲陶瓷滤杯"
          name="手冲陶瓷滤杯"
          spec="米白 · 02 号"
          price="40.00"
          trailing={<StepperControl value={1} />}
        />
      </ShopCard>
      <ShopCard>
        <KeyValueRow label="商品金额" value="¥168.00" />
        <KeyValueRow label="运费" value="¥0.00" />
      </ShopCard>
    </ShopShell>
  );
}

export function ShippingPage() {
  return (
    <ShopShell
      title="配送方式"
      back
      narrow
      dock={
        <>
          <div className="total">
            运费 <Price value="0.00" />
          </div>
          <ShopButton label="下一步" variant="primary" href="/confirm.html" />
        </>
      }
    >
      <ShopCard title="配送方式">
        <ShopRadioGroup
          name="ship"
          value="express"
          options={[
            { value: 'express', label: '快递到家', description: '预计两天内送达', endContent: <Text size="sm">免运费</Text> },
            { value: 'pickup', label: '门店自提', description: '浦东新区世纪大道 100 号', endContent: <Text size="sm">免运费</Text> },
            { value: 'flash', label: '同城极速达', description: '下单后 60 分钟内送达', endContent: <Price value="8.00" /> },
          ]}
        />
      </ShopCard>
      <ShopCard title="送达时段">
        <div className="chips" data-chip-group="slot">
          <ToggleButtonGroup label="送达时段" type="single" value="t1" onChange={() => {}} size="sm">
            <ToggleButton value="t1" label="明天 09:00-12:00" />
            <ToggleButton value="t2" label="明天 14:00-18:00" />
            <ToggleButton value="t3" label="后天 09:00-12:00" />
            <ToggleButton value="t4" label="后天 14:00-18:00" />
          </ToggleButtonGroup>
        </div>
      </ShopCard>
    </ShopShell>
  );
}

export function ConfirmPage() {
  return (
    <ShopShell
      title="确认订单"
      back
      narrow
      dock={
        <>
          <div className="total">
            合计 <Price value="168.00" />
          </div>
          <ShopButton label="提交订单" variant="primary" href="/pay.html" />
        </>
      }
    >
      <ShopCard>
        <div className="row between">
          <Text weight="bold">林小满</Text>
          <Text color="secondary" size="sm">138****5678</Text>
        </div>
        <Text>上海市浦东新区世纪大道 100 号 12 楼</Text>
        <div className="sep">
          <Badge label="默认地址" variant="info" />
        </div>
      </ShopCard>
      <ShopCard>
        <ProductLine
          image="images/coffee-gift-box.jpg"
          alt="精装咖啡礼盒"
          name="精装咖啡礼盒"
          spec="深烘 · 8 袋装"
          price="128.00"
          trailing={<Text color="secondary" size="sm">× 1</Text>}
        />
        <Divider />
        <ProductLine
          image="images/ceramic-dripper.jpg"
          alt="手冲陶瓷滤杯"
          name="手冲陶瓷滤杯"
          spec="米白 · 02 号"
          price="40.00"
          trailing={<Text color="secondary" size="sm">× 1</Text>}
        />
      </ShopCard>
      <ShopCard>
        <KeyValueRow label="商品金额" value="¥168.00" />
        <KeyValueRow label="运费" value="¥0.00" />
        <KeyValueRow label="优惠券" value={<Link href="/confirm.html" weight="semibold">满 199 减 20</Link>} />
        <Divider />
        <KeyValueRow label="应付金额" value="168.00" boldLabel isPrice />
      </ShopCard>
    </ShopShell>
  );
}

export function PayPage() {
  return (
    <ShopShell
      title="选择支付"
      back
      narrow
      dock={
        <ShopButton label="确认支付 ¥168.00" variant="primary" href="/submitted.html" block />
      }
    >
      <ShopCard centered>
        <Text color="secondary" size="sm">应付金额</Text>
        <Price value="168.00" size={32} />
      </ShopCard>
      <ShopCard title="支付方式">
        <ShopRadioGroup
          name="pay"
          value="wechat"
          options={[
            { value: 'wechat', label: '微信支付', description: '推荐使用' },
            { value: 'alipay', label: '支付宝' },
            { value: 'card', label: '银行卡', description: '尾号 8821' },
          ]}
        />
      </ShopCard>
    </ShopShell>
  );
}

export function SubmittedPage() {
  return (
    <ShopShell title="订单提交" narrow>
      <StatusBlock
        iconName="success"
        tone="success"
        title="订单已提交"
        description="订单号 20261213000168"
      />
      <ShopCard>
        <KeyValueRow label="应付金额" value="168.00" isPrice />
        <KeyValueRow label="配送方式" value="快递到家" />
      </ShopCard>
      <div className="row">
        <ShopButton label="查看订单" variant="secondary" href="/orders.html" grow />
        <ShopButton label="去支付" variant="primary" href="/result.html" grow />
      </div>
    </ShopShell>
  );
}

export function ResultPage() {
  return (
    <ShopShell title="支付结果" narrow>
      <StatusBlock
        iconName="success"
        tone="success"
        title="支付成功"
        extra={<Price value="168.00" size={28} />}
      />
      <ShopCard>
        <KeyValueRow label="支付方式" value="微信支付" />
        <KeyValueRow label="支付时间" value="2026-12-13 10:24" />
        <KeyValueRow label="订单号" value="20261213000168" />
      </ShopCard>
      <div className="row">
        <ShopButton label="配送进度" variant="secondary" href="/tracking.html" grow />
        <ShopButton label="继续逛逛" variant="primary" href="/home.html" grow />
      </div>
    </ShopShell>
  );
}
