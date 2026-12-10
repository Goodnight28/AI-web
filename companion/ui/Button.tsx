import type { ButtonHTMLAttributes } from 'react';
import { Icon } from './Icon';

export function Button({ icon, className = '', children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { icon?: string }) {
  return <button type="button" className={'button ' + className} {...props}>{icon && <Icon name={icon} />}{children}</button>;
}
